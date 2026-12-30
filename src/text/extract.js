'use strict';
// Pulls checkable claims out of a markdown or plain text document: links, DOIs,
// arXiv and PubMed ids, ISBNs, citations (inline and in reference lists), arithmetic
// statements and tables with a stated total. Pattern matching only: no network, no model
// calls, and nothing here decides whether a claim is right.
//
// Nothing is dropped in silence, because a reader takes silence as a pass. What
// looks like a source or a sum but could not be read goes in `skipped` with a
// reason, and every number that belongs to no claim goes in `figures`.
//
// Every item has { kind, line, start, end, quote }. Offsets are into the
// normalised text (no BOM, LF line endings). Numbers are kept as decimal
// strings, never JS floats, so they can be recomputed exactly.

const NUM = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`;
const SCALES = { k: 3, thousand: 3, m: 6, million: 6, bn: 9, billion: 9, trillion: 12 };
const SCALE = '(?:thousand|million|billion|trillion|bn)';
// A quantity: optional sign and currency, number, optional scale and percent sign.
// "k" and "M" are scales only when they touch the number and carry a currency.
const QTY = String.raw`(?:[-−](?=[$€£\d]))?[$€£]?${NUM}(?!\d|[,.]\d)(?:\s?%|\s?${SCALE}\b|(?:k|K|m|M|bn|B)\b)?`;
// A unit is any word straight after an operand, except "x", which multiplies.
const UNIT = String.raw`(?:[ \t]?(?![xX](?![A-Za-z])|equals\b|of\b|to\b|in\b|is\b)[A-Za-zµ°][A-Za-zµ°²³/]*)?`;
const OP = String.raw`(?:[-+−–×*·÷/]|[xX](?![A-Za-z]))`;
const EQ = String.raw`(?:=|≈|equals\b)`;

const KNOWN_UNITS = new Set((
  'mm cm m km in ft mi inch inches foot feet yard yards mile miles metre metres meter meters ' +
  'mg g kg t lb lbs oz tonne tonnes ton tons gram grams kilogram kilograms ' +
  'ms s sec secs second seconds min mins minute minutes h hr hrs hour hours day days week weeks month months year years ' +
  'b kb mb gb tb kib mib gib tib byte bytes ml l litre litres liter liters w kw mw kwh wh v a hz khz mhz ghz ' +
  'usd eur gbp dollars euros pounds'
).split(' '));

function parseQty(raw, unit = null) {
  const m = new RegExp(`^([-−])?([$€£])?(${NUM})\\s?(%|[A-Za-z]+)?$`).exec(raw.trim());
  if (!m) return null;
  let u = unit ? unit.trim() || null : null;
  let scale = 0;
  let percent = false;
  if (m[4] === '%') percent = true;
  else if (m[4]) {
    const s = m[4].toLowerCase();
    // "5m" without a currency is five metres, not five million.
    if (m[4].length > 1 && s in SCALES) scale = SCALES[s];
    else if (m[2]) scale = s === 'b' ? 9 : SCALES[s] || 0;
    else u = m[4] + (u ? ` ${u}` : '');
  }
  return { raw: raw.trim(), value: (m[1] ? '-' : '') + m[3].replace(/,/g, ''), scale, currency: m[2] || null, percent, unit: u };
}

// Same length, newlines kept, so offsets and line numbers stay right.
const blank = (s) => s.replace(/[^\n]/g, ' ');

function trimUrl(u) {
  for (;;) {
    const last = u[u.length - 1];
    if (/[.,;:!?'"*_\]}>…’”]/.test(last)) { u = u.slice(0, -1); continue; }
    // A closing bracket belongs to the address only if it was opened inside it.
    if (last === ')' && u.split(')').length > u.split('(').length) { u = u.slice(0, -1); continue; }
    return u;
  }
}

function extract(source) {
  const text = String(source).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const items = [];
  const skipped = [];

  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  const lineOf = (at) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= at) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
  const add = (kind, start, end, fields) => {
    const item = { kind, line: lineOf(start), start, end, quote: text.slice(start, end), ...fields };
    // "about 30% of 200 = 60": the hedge can sit just before what was matched.
    if (/(?:\b(?:about|around|roughly|approximately|approx\.?|nearly|almost|over|some)|[~≈])\s*$/i.test(text.slice(Math.max(0, start - 16), start))) item.hedged = true;
    items.push(item);
    return item;
  };
  const skip = (what, start, end) => skipped.push({ what, line: lineOf(start), quote: (/^code block/.test(what) ? text.slice(start, end).split('\n')[0] : text.slice(start, end).replace(/\s+/g, ' ')).trim().slice(0, 120) });

  // --- code is not prose: blank it, and say so ----------------------------
  let work = blankFences(text, skip);
  work = work.replace(/<!--[\s\S]*?-->/g, blank);
  work = work.replace(/(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g, (m, ticks, body, at) => {
    if (/\d\s*=\s*[$€£]?\d|10\.\d{4,9}\/|https?:\/\/|arxiv:/i.test(body)) skip('inline code', at, at + m.length);
    return blank(m);
  });

  const erase = (start, end) => { work = work.slice(0, start) + blank(work.slice(start, end)) + work.slice(end); };

  // Some older DOIs contain <...>, which markdown also uses. Reading half of one
  // would make a real paper look invented, so it is skipped, not guessed.
  const cutShort = (at) => /^<\d/.test(work.slice(at, at + 2));

  // --- links, and the DOIs and arXiv ids inside them ----------------------
  const markdownLinks = []; // {start, end, text}: a link can be a citation's title
  const addUrl = (url, start, end, form, label) => {
    const doi = /^https?:\/\/(?:dx\.|www\.)?doi\.org\/(10\.\d{4,9}\/.+)$/i.exec(url);
    const arxiv = /^https?:\/\/(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf|html)\/((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?)(?:\.pdf)?(?:[?#].*)?$/i.exec(url);
    const pubmed = /^https?:\/\/(?:pubmed\.ncbi\.nlm\.nih\.gov|(?:www\.)?ncbi\.nlm\.nih\.gov\/pubmed)\/(\d{1,8})\/?(?:[?#].*)?$/i.exec(url);
    if (doi) add('doi', start, end, { doi: decode(doi[1].replace(/[?#].*$/, '')), url, form });
    else if (arxiv) add('arxiv', start, end, { id: arxiv[1], url, form });
    else if (pubmed) add('pmid', start, end, { pmid: pubmed[1], url, form });
    else add('link', start, end, { url, text: label, form });
  };

  let found = [];
  // [text](url "title"), with <url> and one level of brackets in the address.
  const MD = /(!?)\[((?:[^\[\]\n]|\[[^\[\]\n]*\]){0,300})\]\(\s*(?:<([^<>\n]*)>|((?:[^\s()<>]|\([^\s()]*\))*))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
  for (const m of work.matchAll(MD)) {
    const url = m[3] ?? m[4];
    found.push([m.index, m.index + m[0].length]);
    if (!m[1]) markdownLinks.push({ start: m.index, end: m.index + m[0].length, text: m[2] });
    if (/^www\.[^\s/]+\.[a-z]{2,}/i.test(url)) addUrl(`https://${url}`, m.index, m.index + m[0].length, m[1] ? 'image' : 'markdown', m[2]);
    else if (/^https?:\/\//i.test(url)) addUrl(url, m.index, m.index + m[0].length, m[1] ? 'image' : 'markdown', m[2]);
    else if (url && !/^(#|mailto:)/i.test(url)) skip('link that is not a web address', m.index, m.index + m[0].length);
  }
  for (const [a, b] of found) erase(a, b);

  found = [];
  // [label]: url
  for (const m of work.matchAll(/^ {0,3}\[([^\]\n]+)\]:[ \t]*<?(https?:\/\/[^\s<>]+)>?[^\n]*$/gim)) {
    addUrl(m[2], m.index, m.index + m[0].length, 'reference', m[1]);
    found.push([m.index, m.index + m[0].length]);
  }
  for (const [a, b] of found) erase(a, b);

  found = [];
  for (const m of work.matchAll(/https?:\/\/[^\s<>"`|]+/gi)) {
    const url = trimUrl(m[0]);
    if (/doi\.org\/10\./i.test(url) && cutShort(m.index + m[0].length)) { skip('DOI containing < or >', m.index, m.index + m[0].length); found.push([m.index, m.index + m[0].length]); continue; }
    if (!/^https?:\/\/[^/]+/i.test(url)) continue;
    addUrl(url, m.index, m.index + url.length, 'bare', null);
    found.push([m.index, m.index + url.length]);
  }
  for (const [a, b] of found) erase(a, b);

  // www.example.com with no scheme. Looked up as https; `url` says so.
  found = [];
  for (const m of work.matchAll(/(?<![\w/.@-])www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#][^\s<>"`|]*)?/gi)) {
    const url = trimUrl(m[0]);
    addUrl(`https://${url}`, m.index, m.index + url.length, 'www', null);
    found.push([m.index, m.index + url.length]);
  }
  for (const [a, b] of found) erase(a, b);

  // --- identifiers written out in prose -----------------------------------
  found = [];
  for (const m of work.matchAll(/(?<![\w./])(?:doi:\s*|(?:dx\.)?doi\.org\/)?(10\.\d{4,9}\/[^\s"<>|]+)/gi)) {
    const doi = trimUrl(m[1]);
    const end = m.index + m[0].length - (m[1].length - doi.length);
    if (doi.endsWith('/')) continue;
    if (cutShort(m.index + m[0].length)) { skip('DOI containing < or >', m.index, m.index + m[0].length); found.push([m.index, m.index + m[0].length]); continue; }
    add('doi', m.index, end, { doi, url: null, form: 'text' });
    found.push([m.index, end]);
  }
  for (const [a, b] of found) erase(a, b);

  found = [];
  for (const m of work.matchAll(/\barxiv(?:\s+preprint)?(?:\s+arxiv)?\s*:?\s*((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?)(?![\d])/gi)) {
    add('arxiv', m.index, m.index + m[0].length, { id: m[1], url: null, form: 'text' });
    found.push([m.index, m.index + m[0].length]);
  }
  for (const m of work.matchAll(/\b(?:PMID|PubMed(?:\s+ID)?)\s*:?\s*(\d{4,8})\b/gi)) {
    add('pmid', m.index, m.index + m[0].length, { pmid: m[1], url: null, form: 'text' });
    found.push([m.index, m.index + m[0].length]);
  }
  // With the word ISBN, or a hyphenated 978-/979- number on its own.
  for (const m of work.matchAll(/\bISBN(?:-1[03])?\s*:?\s*((?:\d[- ]?){9,12}[\dXx])(?![\d])|(?<![\d-])(97[89]-(?:\d+-){2,3}\d)(?![\d-])/gi)) {
    const digits = (m[1] || m[2]).replace(/[- ]/g, '').toUpperCase();
    if (digits.length !== 10 && digits.length !== 13) { skip('ISBN with the wrong number of digits', m.index, m.index + m[0].length); continue; }
    add('isbn', m.index, m.index + m[0].length, { isbn: digits });
    found.push([m.index, m.index + m[0].length]);
  }
  for (const [a, b] of found) erase(a, b);

  citations(text, work, markdownLinks, add, skip);
  const tableSpans = tables(work, starts, add, skip);
  const listSpans = listTotals(work, starts, add);
  const totalSpans = statedInWords(text, work, add);
  const taken = items.filter((i) => i.kind === 'citation').map((i) => [i.start, i.end]);
  const figures = arithmetic(work, add, skip, [...tableSpans, ...listSpans, ...totalSpans, ...taken])
    .map(([start, end]) => ({ line: lineOf(start), start, end, quote: around(text, start, end) }));

  items.sort((a, b) => a.start - b.start || a.end - b.end);
  skipped.sort((a, b) => a.line - b.line);
  return { items, skipped, figures, lines: starts.length };
}

// A number with a few words either side, so a reader can find it.
function around(text, start, end) {
  const a = text.slice(Math.max(0, start - 30), start).split('\n').pop().replace(/^\S*\s/, (m) => (start > 30 ? '' : m));
  const b = text.slice(end, end + 30).split('\n')[0].replace(/\s\S*$/, '');
  return (a + text.slice(start, end) + b).replace(/\s+/g, ' ').trim();
}

function decode(s) { try { return decodeURIComponent(s); } catch { return s; } }

function blankFences(text, skip) {
  const out = [];
  let open = null; // {mark, at}
  let at = 0;
  for (const line of text.split('\n')) {
    const m = /^ {0,3}(?:>\s?)*\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (open) {
      out.push(' '.repeat(line.length));
      if (m && m[1][0] === open.mark[0] && m[1].length >= open.mark.length && !m[2].trim()) { skip('code block', open.at, at + line.length); open = null; }
    } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      open = { mark: m[1], at };
      out.push(' '.repeat(line.length));
    } else out.push(line);
    at += line.length + 1;
  }
  if (open) skip('code block (never closed, so everything after it)', open.at, text.length);
  return out.join('\n');
}

// --- citations --------------------------------------------------------------
// Three shapes: an entry in a reference list, "Smith et al. (2020)", and
// "Title (Author, Year)". The last one also fits "Summer Olympics (Tokyo, 2021)",
// so a name and a year alone are never enough. Something else has to confirm it
// (see `evidence`), or it goes to `skipped`. Missing a real citation is a gap;
// inventing one would be a false statement.
//
// A title is taken only when its edges are clear, otherwise it is null: guessing
// where one starts would produce false mismatches later.

// Whole month names only: Martin, Mayer and Novak are surnames.
const MONTH = /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|spring|summer|autumn|fall|winter)\.?$/i;
const SMALL = new Set('a an and as at but by for from in into nor of on or over per the to via vs with without'.split(' '));
const YEAR = String.raw`(?:1[5-9]|20)\d{2}`;
const NAME = String.raw`(?:(?:van|von|de|der|den|di|da|la|le|el|al|bin|ibn)\s+)*\p{Lu}[\p{L}'’.-]*`;
const FULL = String.raw`${NAME}(?:\s+${NAME}){0,3}`;
const AUTHORS = String.raw`${FULL}(?:(?:,\s*(?:&|and)?\s*|\s+(?:&|and)\s+)${FULL}){0,8}(?:,?\s+et\s+al\b\.?)?`;
const PAGES = String.raw`(?:,?\s*(?:pp?\.|pages?|vol\.|ch\.|§)\s*[\d–-]+|:\s?\d+(?:[–-]\d+)?)`;
const CITE = new RegExp(String.raw`^(${AUTHORS})(,?)\s+(${YEAR})[a-z]?(${PAGES})?$`, 'u');
// Capitalised only because they start a sentence.
const LEAD_IN = /^(?:In|As|At|By|See|From|For|Per|And|But|While|Although|Though|However|Both|The|This|These|Like|Unlike|Following|According|Since|When|Where|After|Before|Also|Similarly|Recently|Later|Earlier|Work|Research|Studies)\s+/;
const EVENT = /\b(?:olympics?|paralympics?|games|cup|championships?|finals?|conference|summit|festival|expo|tour|election|exhibition|grand prix|awards?)\b/i;

// Place names Node already knows (countries, and one city per time zone), plus
// common host cities. A surname that is also a place needs stronger evidence.
let places = null;
function isPlace(name) {
  if (!places) {
    places = new Set(('atlanta barcelona beijing munich montreal milan turin nagano salt lake city lillehammer albertville calgary ' +
      'sarajevo innsbruck geneva seattle boston philadelphia miami houston dallas austin washington california texas florida ' +
      'osaka kyoto nagoya mumbai delhi bangalore glasgow manchester birmingham edinburgh england scotland wales europe asia africa america rio ' +
      'usa uk eu').split(' ').concat(['salt lake city', 'rio de janeiro', 'san francisco', 'las vegas', 'new delhi']));
    for (const z of Intl.supportedValuesOf('timeZone')) places.add(z.split('/').pop().replace(/_/g, ' ').toLowerCase());
    const regions = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
    for (let a = 65; a < 91; a++) for (let b = 65; b < 91; b++) {
      const n = regions.of(String.fromCharCode(a, b));
      if (n) places.add(n.toLowerCase());
    }
    for (const s of ['south korea', 'korea', 'russia', 'turkey', 'new york', 'los angeles']) places.add(s);
  }
  const n = name.trim().toLowerCase();
  return places.has(n) || /(?:^|\s)(?:d\.c|u\.s|u\.k|u\.s\.a|l\.a|n\.y)\.?$/.test(n);
}

const fold = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const nameWords = (s) => fold(s).match(/\p{L}{2,}/gu) || [];
const splitNames = (s) => s.replace(/,?\s+et\s+al\b\.?/i, '').split(/\s*(?:,|&|\band\b)\s*/).filter(Boolean);

function citations(text, work, markdownLinks, add, skip) {
  const lists = referenceLists(text, work, markdownLinks);
  const refs = []; // {words:Set, year}
  let prose = work;
  // A citation can be a link's text: [Smith et al. (2019)](https://...).
  for (const l of markdownLinks) {
    if (/https?:|www\.|10\.\d{4}/i.test(l.text)) continue;
    prose = prose.slice(0, l.start + 1) + l.text + prose.slice(l.start + 1 + l.text.length);
  }
  const claim = (a, b) => { prose = prose.slice(0, a) + blank(prose.slice(a, b)) + prose.slice(b); };
  const inList = (at) => lists.some((l) => at >= l.start && at < l.end);

  for (const l of lists) {
    for (const e of l.entries) {
      const p = parseEntry(e.clean);
      if (!p) continue;
      add('citation', e.start, e.end, { ...p, venue: parseVenue(e.clean.replace(/\*\*|__/g, '')), form: 'reference', evidence: 'reference list' });
      refs.push({ words: new Set(nameWords(p.authors)), year: p.year });
      claim(e.start, e.end);
      e.read = true;
    }
  }
  const listed = (authors, year) => {
    const first = nameWords(splitNames(authors)[0] || '').pop();
    return !!first && refs.some((r) => r.year === year && r.words.has(first));
  };

  // A full reference with no "References" heading over it, as in a chat answer:
  // "1. Smith, J., & Lee, A. (2020). "Title." *Venue*." Authors with initials, the
  // year in brackets straight after them, then a title. "Smith, J. (2020) showed" is a
  // sentence, so the title must follow a full stop or open with a quote or italics.
  for (const m of prose.matchAll(/^[^\n]{20,900}$/gm)) {
    if (inList(m.index)) continue;
    const marker = (MARKER.exec(m[0]) || /^\s*/.exec(m[0]))[0].length;
    const start = m.index + marker;
    let raw = text.slice(start, m.index + m[0].length);
    for (const l of markdownLinks) if (l.start >= start && l.end <= m.index + m[0].length) raw = raw.replace(text.slice(l.start, l.end), () => l.text);
    const body = raw.replace(/\*\*|__/g, '').replace(/<?https?:\/\/[^\s<>]+>?/gi, ' ').replace(/(?:doi:\s*)?10\.\d{4,9}\/\S+/gi, ' ').replace(/\s+/g, ' ').trim();
    const people = peopleEnd(body);
    if (!people || !/(?:^|[\s,])\p{Lu}\./u.test(body.slice(0, people)) || !new RegExp(String.raw`^[\s.,]*\(${YEAR}[a-z]?(?:,[^)]{1,30})?\)(?:[.:,]\s*["“*_]?\p{Lu}|\s*["“*_]\p{Lu})`, 'u').test(body.slice(people))) continue;
    const p = parseEntry(body);
    if (!p || !p.title) continue;
    add('citation', start, m.index + m[0].trimEnd().length, { ...p, venue: parseVenue(body), form: 'reference', evidence: 'full reference' });
    refs.push({ words: new Set(nameWords(p.authors)), year: p.year });
    claim(m.index, m.index + m[0].length);
  }

  // (Author, Year), with a title before it or not; several split by ";"
  for (const m of prose.matchAll(/[([]([^()[\]\n]{3,200}(?:\n[^()[\]\n]{1,200})?)[)\]]/g)) {
    const parts = m[1].split(';').map((p) => p.replace(/\s+/g, ' ').trim().replace(/^(?:see(?:\s+also)?|e\.g\.,?|cf\.|as cited in|cited in)\s+/i, ''));
    const cites = [];
    for (const p of parts) {
      const c = CITE.exec(p);
      // Without a comma or "et al." it is a name and a number: "(Windows 2019)".
      if (!c || MONTH.test(c[1]) || !(c[2] || /et al/.test(p))) continue;
      cites.push({ authors: c[1], year: Number(c[3]), pages: !!c[4] });
    }
    if (!cites.length) continue;
    const end = m.index + m[0].length;
    const t = cites.length === 1 && parts.length === 1 ? titleBefore(text, prose, m.index, markdownLinks) : null;
    const start = t ? t.start : m.index;
    const before = prose.slice(Math.max(0, start - 40), start);
    const after = prose.slice(end, end + 40);
    const worded = /\b(?:according to|cited in|as (?:reported|described|shown|argued|noted) (?:in|by))\s+(?:the\s+)?["“*_]*$/i.test(before) ||
      /^\s*(?:found|finds|report(?:s|ed)?|argue[sd]?|conclude[sd]?|suggest(?:s|ed)?|note[sd]?|estimate[sd]?)\s+that\b/i.test(after) || /^[([]\s*(?:as )?cited in\b/i.test(m[0]);
    const anyEtAl = cites.some((c) => /et al/.test(c.authors));
    for (const c of cites) {
      const names = splitNames(c.authors);
      const place = names.some(isPlace) || (t && EVENT.test(t.title));
      const evidence = /et al/.test(c.authors) ? 'et al.'
        : c.pages ? 'page number'
          : listed(c.authors, c.year) ? 'reference list'
            : /(?<![\p{L}.])\p{Lu}\.(?![\p{L}])/u.test(c.authors) ? 'initials' // "Darwin, C."; "D.C." does not match
            : place ? null
              : inList(m.index) ? 'reference list'
                : t && t.from === 'link' ? 'linked title'
                    : anyEtAl ? 'cited beside an et al.'
                      : worded ? 'wording' : null;
      for (const l of lists) for (const e of l.entries) if (m.index >= e.start && m.index < e.end) e.read = true;
      if (!evidence) { skip('looks like a citation, but nothing confirms it', start, end); continue; }
      add('citation', start, end, { title: t ? t.title : null, titleFrom: t ? t.from : null, authors: c.authors, year: c.year, form: 'inline', evidence });
    }
    claim(m.index, end);
  }

  // Authors, "Title" (RAID 2020). Films and songs are written almost the same way
  // (Queen, "Bohemian Rhapsody" (1975)), so it takes two authors or "et al.", and a
  // venue beside the year.
  const titled = new RegExp(String.raw`(?<![\p{L}\p{N}])(${AUTHORS}),?\s+(?:["“]([^"“”\n]{8,250})["”]|\*([^*\n]{8,250})\*),?\s*\(((?:[\p{L}&'’.-]+\s+){1,6}?)(${YEAR})\)`, 'gu');
  const read = [];
  for (const m of prose.matchAll(titled)) {
    const lead = LEAD_IN.exec(m[1]);
    const start = m.index + (lead ? lead[0].length : 0);
    const authors = text.slice(start, m.index + m[1].length).replace(/\s+/g, ' ');
    const venue = m[4].trim();
    const several = /et\s+al/.test(authors) || splitNames(authors).length > 1;
    const isVenue = /(?<!\p{L})\p{Lu}[\p{L}&]*\p{Lu}/u.test(venue) || /\b(?:proc|journal|conference|symposium|workshop|transactions|review|letters|press|nature|science)\b/i.test(venue);
    if (!several || !isVenue || MONTH.test(venue) || splitNames(authors).some(isPlace)) continue;
    const end = m.index + m[0].length;
    add('citation', start, end, { title: tidy(m[2] || m[3]), titleFrom: m[2] ? 'quotes' : 'emphasis', authors, year: Number(m[5]), form: 'inline', evidence: 'authors, title and venue' });
    read.push([start, end]);
  }
  for (const [a, b] of read) claim(a, b);

  // "Smith et al. (2020)", "Smith et al., 2020", "Smith et al., *Nature* 2020", "Smith and colleagues (2020)"
  const narrative = new RegExp(String.raw`(?<![\p{L}\p{N}])(${FULL}(?:(?:,\s*(?:&|and)?\s*|\s+(?:&|and)\s+)${FULL}){0,3})(?:,?\s+et\s+al\b\.?|\s+and\s+(?:colleagues|co-?workers|coauthors))(?:['’]s)?,?\s*(?:[*_]?\p{Lu}[\p{L}&. ]{1,40}?[*_]?,?\s+)?[([]?(${YEAR})[a-z]?(?:${PAGES})?[)\]]?(?!\d)`, 'gu');
  const spans = [];
  for (const m of prose.matchAll(narrative)) {
    const lead = LEAD_IN.exec(m[1]);
    const start = m.index + (lead ? lead[0].length : 0);
    const end = m.index + m[0].length;
    const authors = text.slice(start, m.index + m[1].length).replace(/\s+/g, ' ');
    add('citation', start, end, { title: null, titleFrom: null, authors: `${authors} et al.`, year: Number(m[2]), form: 'inline', evidence: 'et al.' });
    spans.push([m.index, end]);
  }
  for (const [a, b] of spans) claim(a, b);

  // "Smith (2020)" and "Smith and Jones (2020)": films and products are written
  // the same way ("Avatar (2009)"), so only a match in the reference list, or
  // "according to", makes it a citation.
  const plain = new RegExp(String.raw`(?<![\p{L}\p{N}])(${FULL}(?:(?:,\s*(?:&|and)?\s*|\s+(?:&|and)\s+)${FULL}){0,3})(?:['’]s)?\s+\((${YEAR})[a-z]?(${PAGES})?\)`, 'gu');
  const named = [];
  for (const m of prose.matchAll(plain)) {
    const lead = LEAD_IN.exec(m[1]);
    const start = m.index + (lead ? lead[0].length : 0);
    const end = m.index + m[0].length;
    const authors = text.slice(start, m.index + m[1].length).replace(/\s+/g, ' ');
    const year = Number(m[2]);
    const worded = /\baccording to\s+$/i.test(prose.slice(Math.max(0, start - 20), start)) && !splitNames(authors).some(isPlace);
    const evidence = listed(authors, year) ? 'reference list' : m[3] ? 'page number' : worded ? 'wording' : null;
    if (evidence) add('citation', start, end, { title: null, titleFrom: null, authors, year, form: 'inline', evidence });
    else if (LEAD_IN.test(`${authors} `) || MONTH.test(authors)) continue;
    else skip('looks like a citation, but nothing confirms it', start, end);
    named.push([start, end]);
  }
  for (const [a, b] of named) claim(a, b);

  for (const l of lists) for (const e of l.entries) if (!e.read && new RegExp(`(?<![\\w-])${YEAR}(?![\\w-])`).test(e.clean)) { skip('reference-list entry doomdiff could not read', e.start, e.end); claim(e.start, e.end); }

  leftoverSources(prose, claim, skip, () => prose, lists.length > 0);
}

// Words that make "(in May 2026)" a date rather than a source.
const DATE_WORD = /^(?:in|on|by|as|of|at|since|from|until|till|to|and|or|the|early|mid|late|circa|ca?|c|around|about|updated|published|accessed|retrieved|ad|bc|q[1-4]|h[12]|week|month|year|mon|tues?|wed|thurs?|fri|sat|sun|(?:mon|tues|wednes|thurs|fri|satur|sun)day|st|nd|rd|th)\.?$/i;
const STUDY = '(?:study|survey|report|paper|analysis|poll|review|article|research|audit|meta-analysis|white ?paper)';

// Everything still source-shaped once the real citations are gone. There may be
// nothing to look up, but saying nothing would read as "checked".
function leftoverSources(_, claim, skip, now, hasList) {
  const NOTHING = 'names a source, but gives nothing to look up';
  const sweep = (re, what, keep = () => true) => {
    const spans = [];
    for (const m of now().matchAll(re)) if (keep(m)) { skip(what, m.index, m.index + m[0].length); spans.push([m.index, m.index + m[0].length]); }
    for (const [a, b] of spans) claim(a, b);
  };
  sweep(/\bPMC\s*:?\s*\d{5,9}\b/g, 'PubMed Central id, not looked up');
  // (Reuters, May 2026), (Edison 2025), [Smith 2020], (2023 Stanford study)
  sweep(new RegExp(String.raw`[([][^()[\]\n]{2,160}[)\]]`, 'g'), NOTHING, (m) => {
    if (!new RegExp(`(?<![\\w-])${YEAR}[a-z]?(?![\\w-])`).test(m[0])) return false;
    const words = (m[0].match(/\p{L}[\p{L}\p{N}'’.&-]*/gu) || []).filter((w) => !DATE_WORD.test(w) && !MONTH.test(w));
    return words.some((w) => /\p{Lu}/u.test(w)) || new RegExp(`\\b${STUDY}\\b`, 'i').test(m[0]);
  });
  // GPT-4 (2023), and other names the citation pattern does not cover
  sweep(new RegExp(String.raw`(?<!\S)[*_"“'(]*(\S{1,60})\s+[([]${YEAR}[a-z]?[)\]]`, 'gu'), NOTHING, (m) => /\p{Lu}/u.test(m[1]) && !DATE_WORD.test(m[1]) && !MONTH.test(m[1]) && !LEAD_IN.test(`${m[1]} `));
  // A full reference sitting in the text with no heading over it
  sweep(/^[^\n]{20,600}$/gm, 'full reference outside a reference list, not read', (m) => {
    const body = m[0].replace(MARKER, '').trim();
    const n = peopleEnd(body);
    return n > 0 && /(?:\p{Lu}\.|\s\p{Lu}{1,3}[,.;]|et al)/u.test(body.slice(0, n + 1)) && new RegExp(`(?<![\\w-])${YEAR}(?![\\w-])`).test(body.slice(n));
  });
  sweep(/(?<![\p{L}'’-])\p{Lu}[\p{L}'’-]+(?:,?\s+(?:(?:and|&)\s+)?\p{Lu}[\p{L}'’-]+){0,3},?\s+et\s+al\b\.?/gu, '"et al." with no year');
  sweep(/\baccording to\s+[^.,;:()\n]{2,60}/gi, NOTHING, (m) => /\p{Lu}/u.test(m[0].slice(1)) || new RegExp(`\\b${STUDY}\\b`, 'i').test(m[0]));
  sweep(new RegExp(String.raw`\b(?:an?|the|one|this)\s+(?:[\p{L}-]+\s+){0,3}${YEAR}\s+(?:[\p{L}-]+\s+){0,3}${STUDY}\b|\b${STUDY}\s+(?:by|from)\s+(?:the\s+)?\p{Lu}[\p{L}&.-]*(?:\s+\p{Lu}[\p{L}&.-]*){0,4}`, 'gu'), NOTHING);
  sweep(/^ {0,3}\[\^[^\]\n]{1,20}\]:[^\n]+$/gm, 'footnote doomdiff could not read', (m) => /\p{L}{3}/u.test(m[0].replace(/^[^:]*:/, '')));
  // "in Nature, 2019"
  sweep(new RegExp(String.raw`(?<![\p{L}\p{N}])\p{Lu}[\p{L}'’&-]+(?:\s\p{Lu}[\p{L}'’&-]+){0,4},\s${YEAR}(?![\w-])`, 'gu'), NOTHING, (m) => { const w = m[0].replace(/,.*/, '').split(' '); return !w.every((x) => DATE_WORD.test(x) || MONTH.test(x)); });
  if (!hasList) sweep(/(?<![\w\]])\[\d{1,3}(?:\s*[,–-]\s*\d{1,3})*\](?![\w([:])/g, 'numbered citation, but no reference list was found');
  sweep(/(?<![\w@/.-])(?:[a-z0-9-]+\.)+(?:com|org|net|edu|gov|int|info|io|ai|dev|co(?:\.[a-z]{2})?|ac\.[a-z]{2})(?:\/[^\s<>"`|)]*)?(?![\w-])/gi, 'web address with no http:// or www.');
}

function titleBefore(text, work, paren, markdownLinks) {
  let end = paren;
  while (end > 0 && /[ \t\n]/.test(text[end - 1])) end--;
  if (/\n[ \t]*\n/.test(text.slice(end, paren))) return null;

  const link = markdownLinks.find((l) => l.end === end);
  if (link) return { start: link.start, title: tidy(link.text), from: 'link' };

  const before = text.slice(Math.max(0, end - 300), end);
  const base = end - before.length;
  const marked = /(["“])([^"“”\n]*(?:\n[^"“”\n]+)?)["”][,.]?$|(\*\*|__|\*|_)(?=\S)((?:(?!\3)[^\n]|\n(?!\s*\n))+?)\3[,.]?$/.exec(before);
  if (marked) return { start: base + marked.index, title: tidy(marked[2] ?? marked[4]), from: marked[1] ? 'quotes' : 'emphasis' };

  // Capitalised words, read backwards; small words may sit between them.
  const words = [...work.slice(base, end).matchAll(/\S+/g)];
  let first = -1;
  let capitals = 0;
  for (let i = words.length - 1; i >= 0; i--) {
    const w = words[i][0];
    if (i < words.length - 1 && /[.!?;]["')]*$/.test(w)) break; // the previous sentence
    const bare = w.replace(/^["“'(]+|[,:"”')]+$/g, '');
    if (/^[\p{Lu}\d]/u.test(bare)) { first = i; if (/^\p{Lu}/u.test(bare)) capitals++; }
    else if (!SMALL.has(bare.toLowerCase())) break;
  }
  if (capitals < 2) return null; // one capital is as likely a name or a sentence start
  const start = base + words[first].index;
  return { start, title: tidy(text.slice(start, end)), from: 'capitals' };
}

const tidy = (s) => s.replace(/\s+/g, ' ').replace(/^[\s*_"“']+|[\s*_"”',.]+$/g, '').trim();

// --- reference lists ---

const REF_HEADING = /^ {0,3}(?:#{1,6}\s*)?(?:\*\*|__)?(?:\d+\.?\s+)?(?:references|bibliography|works cited|literature cited|citations|sources|reference list)(?:\*\*|__)?\s*:?(?:\*\*|__)?\s*#*\s*$/i;
const MARKER = /^\s*(?:[-*+]\s+|\[\^?\w{1,12}\]:?\s+|\(?\d{1,3}[.)]\s+)/;

// The block under such a heading, up to the next heading, cut into entries.
function referenceLists(text, work, markdownLinks) {
  const lists = [];
  const lines = text.split('\n');
  const workLines = work.split('\n');
  const at = [0];
  for (const l of lines) at.push(at[at.length - 1] + l.length + 1);
  for (let i = 0; i < lines.length; i++) {
    if (!REF_HEADING.test(workLines[i])) continue;
    // "References" over a line of dashes is a heading too.
    const underlined = /^ {0,3}(?:-{2,}|={2,})\s*$/;
    const first = underlined.test(lines[i + 1] || '') ? i + 2 : i + 1;
    let end = first;
    while (end < lines.length && !/^ {0,3}#{1,6}\s/.test(lines[end]) && !/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[end]) && !(lines[end].trim() && underlined.test(lines[end + 1] || ''))) end++;
    const body = [];
    for (let k = first; k < end; k++) body.push(k);
    const marked = body.some((k) => MARKER.test(lines[k]));
    const entries = [];
    let cur = null;
    const push = () => { if (cur) entries.push(cur); cur = null; };
    for (const k of body) {
      const raw = lines[k];
      if (!raw.trim()) { push(); continue; }
      if (/^\s*\|/.test(raw)) { push(); continue; } // a table is not a list
      const starts = marked ? MARKER.test(raw) : !cur || (!/^\s/.test(raw) && peopleEnd(raw) > 0 && new RegExp(`\\b${YEAR}\\b`).test(lines.slice(cur.from, k).join(' ')));
      if (starts) { push(); cur = { from: k, to: k }; } else if (cur) cur.to = k;
      else if (!marked) cur = { from: k, to: k };
    }
    push();
    for (const e of entries) {
      const lead = marked ? (MARKER.exec(lines[e.from]) || [''])[0].length : /^\s*/.exec(lines[e.from])[0].length;
      e.start = at[e.from] + lead;
      e.end = at[e.to] + lines[e.to].trimEnd().length;
      // Link text stays, addresses go: a year or a name inside a URL is not one.
      let c = text.slice(e.start, e.end);
      for (const l of markdownLinks) if (l.start >= e.start && l.end <= e.end) c = c.replace(text.slice(l.start, l.end), () => l.text);
      e.clean = c.replace(/<?https?:\/\/[^\s<>]+>?/gi, ' ').replace(/(?:doi:\s*)?10\.\d{4,9}\/\S+/gi, ' ').replace(/\s+/g, ' ').trim();
    }
    lists.push({ start: at[first] ?? text.length, end: at[end] ?? text.length, entries });
    i = Math.max(i, end - 1);
  }
  return lists;
}

// Author lists as reference lists write them: "Smith, J., & Lee, A. B.",
// "J. Smith and A. Lee", "Smith J, Lee AB", or a full name.
// Read one person at a time, left to right. As a single pattern this backtracks
// without end on a long list, and real papers have hundreds of authors.
const LAST = String.raw`(?:(?:van|von|de|der|den|di|da|la|le|el|al|bin|ibn)\s+)*\p{Lu}[\p{L}'’-]*`;
const INITIALS = String.raw`(?:\p{Lu}\.[\s-]?){1,4}`;
const PERSON = new RegExp(String.raw`${LAST}(?:[\s]${LAST}){0,2},\s*${INITIALS}|${INITIALS}\s*${LAST}(?:\s${LAST})?|(?:${LAST}\s)?${LAST}\s\p{Lu}{1,3}(?=[,;\s]|\.(?!\s\p{Lu}[\p{L}'’-]+[,.]))|${LAST},\s\p{Lu}\p{Ll}+(?:\s\p{Lu}\.)?|${LAST}(?:\s(?:\p{Lu}\.\s)?${LAST}){1,3}`, 'uy');
const SUFFIX = /,?\s+(?:Jr|Sr|II|III|IV)\b\.?/y;
const BETWEEN = /\.?\s*[,;]?\s*(?:&|\band\b)\s*|\.?\s*[,;]\s*(?:(?:…|\.\.\.)\s*(?:&\s*)?)?/y;
const ET_AL = /,?\s*et\s+al\b\.?/y;

// Where the names at the start of an entry end; 0 when it does not start with one.
function peopleEnd(s) {
  let end = 0;
  let at = 0;
  for (let n = 0; n < 2000; n++) {
    PERSON.lastIndex = at;
    const m = PERSON.exec(s);
    if (!m) break;
    end = at + m[0].trimEnd().length;
    SUFFIX.lastIndex = end;
    if (SUFFIX.exec(s)) end = SUFFIX.lastIndex;
    BETWEEN.lastIndex = end;
    const sep = BETWEEN.exec(s);
    if (!sep) break;
    at = BETWEEN.lastIndex;
  }
  if (!end) { const m = new RegExp(`^${LAST}(?=,?\\s+et\\s+al\\b)`, 'u').exec(s); if (m) end = m[0].length; }
  ET_AL.lastIndex = end;
  return end && ET_AL.exec(s) ? ET_AL.lastIndex : end;
}

// Journal, volume, issue and pages, in the four ways reference lists write them:
// "*Journal*, 8(1), 44–61", "*Journal, 8*(1), 44–61", "*Journal*, vol. 8, no. 1,
// 2019, pp. 44–61" and "Journal. 2019;8(1):44-61".
function parseVenue(s) {
  const RANGE = String.raw`(\d{1,6})\s*[-–—]\s*(\d{1,6})(?![\d])`;
  const m = new RegExp(String.raw`[*_]([^*_\d][^*_]{2,150}?)(?:[*_],?\s*|,\s*)(\d{1,4})[*_]?\s*(?:\(\s*(\d{1,4})\s*\))?\s*[*_]?\s*[,:]\s*(?:pp?\.\s*)?${RANGE}`).exec(s)
    || new RegExp(String.raw`[*_]([^*_\d][^*_]{2,150}?)[*_],?\s*vol\.\s*(\d{1,4}),?\s*(?:no\.\s*(\d{1,4}),?\s*)?[^*_]{0,40}?pp?\.\s*${RANGE}`, 'i').exec(s)
    || new RegExp(String.raw`(?:^|[.?!]\s+)([\p{L}][\p{L}&'’ -]{2,100})\.\s+${YEAR}[^;\d]{0,12};\s*(\d{1,4})\s*(?:\(\s*(\d{1,4})\s*\))?\s*:\s*${RANGE}`, 'u').exec(s);
  if (!m) return null;
  let last = m[5];
  if (last.length < m[4].length) last = m[4].slice(0, m[4].length - last.length) + last; // 436-44
  const pages = [Number(m[4]), Number(last)];
  return pages[1] >= pages[0] ? { journal: tidy(m[1]), volume: m[2], issue: m[3] || null, pages } : null;
}

function parseEntry(raw) {
  const s = raw.replace(/\*\*|__/g, '').trim();
  const out = (authors, year, title, titleFrom) => {
    const a = authors.replace(/[\s,.:]+$/, (m) => (/\./.test(m) && /(?:\b\p{Lu}|et al)$/u.test(authors.slice(0, -m.length)) ? '.' : '')).trim();
    if (!a || a.length > 600 || splitNames(a).every(isPlace) || MONTH.test(a)) return null;
    const t = title ? tidy(title) : null;
    return { title: t && /\p{L}{2}/u.test(t) ? t : null, titleFrom: t ? titleFrom : null, authors: a, year: Number(year) };
  };
  // The title at the start of what follows the names: quoted, in italics, or up
  // to the first full stop. "Title, Publisher, City" has no clear edge: null.
  const titleOf = (r) => {
    let t = /^["“]([^"“”]{4,300})["”]/.exec(r) || /^[*_]([^*_]{4,300})[*_]/.exec(r);
    if (t) return t[1];
    t = /^(.+?[?!]|.+?)(?=(?<!\b(?:no|vol|pp?|pg|ch|eds?|eng|proc|st|dr|vs|[A-Z]))\.(?:\s|$)|(?<=[?!])\s|$)/i.exec(r);
    if (!t || t[1][0] === '(') return null;
    return /,.*(?:\d|\b(?:press|publi\w*|journal|university|springer|wiley|elsevier|proc\w*|trans\w*|math\w*|new york|london)\b)/i.test(t[1]) ? null : t[1];
  };
  const quoted = /["“]([^"“”]{4,300})["”]/.exec(s);
  let m;

  const lastYear = (r) => { const y = [...r.matchAll(new RegExp(`(?<![\\d–-])(${YEAR})(?![\\d–-])`, 'g'))].pop(); return y ? y[1] : null; };
  const people = peopleEnd(s);
  // An organisation can be the author, when the year or a quoted title follows.
  const org = (upTo) => /^\p{Lu}[\p{L}\d&'’. -]{2,80}$/u.test(upTo.trim());

  // Authors (Year[, Month]). Title.
  const dated = new RegExp(String.raw`[\s.,]*\((${YEAR})[a-z]?(?:,[^)]{1,30})?\)[.,:]?\s*`).exec(s);
  if (dated && (dated.index <= people + 1 && people ? true : org(s.slice(0, dated.index)))) {
    const rest = s.slice(dated.index + dated[0].length);
    const initial = /^\./.test(dated[0]) && /(?:^|[\s.-])\p{Lu}$/u.test(s.slice(0, dated.index));
    if (rest) return out(s.slice(0, dated.index + (initial ? 1 : 0)), dated[1], titleOf(rest), 'reference list');
  }
  // Authors, "Title," venue, year.
  if (quoted) {
    const names = s.slice(0, quoted.index).replace(/[\s.,:]+$/, '');
    if (names && ((people && people >= names.length) || org(names))) {
      const y = lastYear(s.slice(quoted.index + quoted[0].length));
      if (y) return out(names, y, quoted[1], 'reference list');
    }
  }
  if (!people) return null;
  const rest = s.slice(people).replace(/^[\s.,:]+/, '');
  // Authors. *Book title*. Publisher, year. Only when nothing but names comes
  // first: elsewhere the italics are the journal.
  if ((m = /^[*_]([^*_]{4,300})[*_](.*)$/.exec(rest))) {
    const y = lastYear(m[2]);
    if (y) return out(s.slice(0, people), y, m[1], 'reference list');
  }
  // Authors. Year. Title.
  if ((m = new RegExp(String.raw`^(${YEAR})[a-z]?[.,]\s+(.+)$`).exec(rest))) return out(s.slice(0, people), m[1], titleOf(m[2]), 'reference list');
  // Authors. Title. Venue, year. The names must look like authors (initials or
  // "et al."), not just capitalised words.
  const y = lastYear(rest);
  if (y && /(?:\p{Lu}\.|\s\p{Lu}{1,3}[,.;]|et al)/u.test(s.slice(0, people + 1))) {
    const t = titleOf(rest);
    return out(s.slice(0, people), y, t && !t.includes(y) ? t : null, 'reference list');
  }
  return null;
}

// --- totals and means stated in words -----------------------------------------
// "The base takes 3 calls, the diff takes 4, and scope adds 2, for a total of 10."
// "The runs took 12, 18 and 24 ms, a mean of 20."
// Only a plain list counts: one figure in each part, the same kind of thing
// throughout, and no word that could mean anything but listing them. When the list is
// not that plain, the claim is still kept, with the reason in `doubt`, so the report
// can show the closest reading without accusing anyone. `earlier` holds the figures
// before the sentence in its paragraph, which the total may include.

const NUMBER_WORD = /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|dozens?|couple|few|several|some|another|rest|remaining|remainder|both|single)\b/i;
const NOT_ADDING = /\b(?:minus|less|fewer|remov\w*|delet\w*|sav(?:e|es|ed|ing)|drop\w*|cut\w*|reduc\w*|subtract\w*|exclud\w*|except|without|los[et]\w*|refund\w*|discount\w*|off|return\w*|cancel\w*|each|every|per|times|twice|double\w*|triple\w*|half|average\w*|includ\w*|of which|from|to|between|about|around|roughly|approximately|nearly|almost|over|under|more|most|least|beyond|besides|apart|aside|addition|also|along|together|extra|other|already|again|if|or|not)\b/i;
const NOT_A_PLAIN_MEAN = /\b(?:weighted|pooled|adjusted|trimmed|geometric|harmonic|moving|rolling|running|median|mode|means?|averages?|overall|typical|usual|expected|target|national|previous|last|sd|se|p|n)\b/i;
// Figures that name things rather than count them: "phases 1, 2 and 3".
const LABELS = /\b(?:grades?|class(?:es)?|groups?|phases?|days?|weeks?|months?|quarters?|years?|rounds?|steps?|levels?|sections?|chapters?|versions?|runs?|trials?|tests?|questions?|items?|options?|rows?|columns?|lines?|pages?|figures?|tables?|equations?|rooms?|campus(?:es)?|ages?|aged|nos?\.?|numbers?|batch(?:es)?|lots?|sites?|ports?|units?|routes?|types?|stages?|games?|episodes?|seasons?|parts?|sizes?|series|studies|study|experiments?|articles?|rules?|clauses?|hypothes[ie]s|objectives?|tasks?|tickets?|issues?|patch(?:es)?|layers?|channels?|zones?|wards?|blocks?|floors?|teams?|players?|users?|customers?|participants?|subjects?|patients?)(?:\s+of)?\s*$/i;

// No pattern may start with open-ended space: a code block is blanked to spaces before
// this runs, and every one of them would be a new place to start.
const SEP = String.raw`(?:[,;(]|(?<!\s)\s{1,9}[–—-])\s*`;
// Within one sentence, which may be wrapped over several lines.
const CHAR = String.raw`(?:[^.;:!?()\n]|\.(?=\d)|\n(?!\s*(?:\n|[-*+]\s|\d+[.)]\s)))`;
const HEAD = String.raw`(?:combined\s+|grand\s+|overall\s+)?`;
const RESULT = String.raw`\s*(?<n>${QTY})(?<unit>${UNIT})`;
// Each of these was run over 40,000 real paragraphs before it was kept. Looser ones
// ("total 9", "average 9", "The total was 9.") matched only code and logs, and are out.
// NOT_MET: no real sentence of that form turned up in them, so it has only been shown
// not to misfire. Those never call anything wrong; they show the closest reading.
const MET = true;
const NOT_MET = false;
// where: is the list before the words, inside them, or after them?
const STATED = [
  [MET, 'total', 'before', String.raw`(?:(?:,\s*)?(?:for|with|giving|making|bringing\s+(?:it|us|that|the\s+total)\s+to|which\s+(?:is|makes|gives)|so\s+that(?:['’]s|\s+is|\s+makes))\s+(?:a|the)\s+${HEAD}total\s+of|,\s*(?:(?:which\s+)?(?:totall?ing|totals|adding\s+up\s+to|adds\s+up\s+to|comes\s+to)|so\s+the\s+total\s+(?:is|comes\s+to)))\s${RESULT}`],
  [NOT_MET, 'total', 'before', String.raw`${SEP}(?:or\s+|that(?:['’]s|\s+is)\s+)?a\s+${HEAD}total\s+of\s${RESULT}`],
  [MET, 'total', 'before', String.raw`${SEP}(?:or|so|making|giving|for|that(?:['’]s|\s+is)|which\s+(?:is|makes))?${RESULT}(?:\s+[a-z]+)?\s+(?:in\s+total|altogether|in\s+all)\b`],
  [NOT_MET, 'total', 'before', String.raw`\b(?:add\s+up\s+to|adds\s+up\s+to|added\s+up\s+to|sum\s+to|sums\s+to)\s${RESULT}`],
  [MET, 'total', 'inside', String.raw`\b(?:sum|total)\s+of\s+(?<list>${CHAR}{0,80}?\d${CHAR}{0,300}?)\s*,?\s*(?:is|was|equals|=|comes\s+to|gives)\s${RESULT}`],
  [NOT_MET, 'total', 'after', String.raw`\btotal\s+of${RESULT}(?:\s+[a-z-]+){0,4}\s*[(:]\s*(?<list>(?!\s*\()${CHAR}{0,80}?\d${CHAR}{0,300}?)(?=\)|[.;!?](?:\s|$)|\n\s*\n|$)`],
  [NOT_MET, 'mean', 'before', String.raw`(?:${SEP}(?:(?:or|with|for|giving|making|which\s+(?:is|gives)|that(?:['’]s|\s+is))\s+)?|\b(?:with|for|giving)\s+)(?:a|an|the)\s+(?:mean|average)\s+of\s${RESULT}`],
  [NOT_MET, 'mean', 'before', String.raw`${SEP}(?:which\s+)?averag(?:ing|es|ed)\s+(?:out\s+)?(?:at\s+|to\s+)?${RESULT}`],
  [NOT_MET, 'mean', 'before', String.raw`[(]\s*(?:mean|average|avg\.?)\s*[:=]?${RESULT}\s*\)`],
  [NOT_MET, 'mean', 'before', String.raw`${SEP}(?:or|so)?${RESULT}(?:\s+[a-z]+)?\s+on\s+average\b`],
  [MET, 'mean', 'inside', String.raw`\b(?:mean|average)\s+of\s+(?:the\s+)?(?:(?:numbers|values|figures|scores)\s+)?(?<list>${CHAR}{0,80}?\d${CHAR}{0,300}?)\s*,?\s*(?:is|was|equals|=|comes\s+to)\s${RESULT}`],
  [NOT_MET, 'mean', 'after', String.raw`\b(?:mean|average|averaging)\s+(?:of\s+)?${RESULT}(?:\s+[a-z-]+){0,4}\s*[(:]\s*(?<list>(?!\s*\()${CHAR}{0,80}?\d${CHAR}{0,300}?)(?=\)|[.;!?](?:\s|$)|\n\s*\n|$)`],
].map(([met, what, where, re], i) => ({ met, what, where, first: i === 0, re: new RegExp(re, 'gid') }));

const IS_YEAR = new RegExp(`^${YEAR}$`);
const ONE_FIGURE = new RegExp(String.raw`^(?:[^\d$€£]*[\s(])?(${QTY})(?=$|[\s).])([^\d]*)$`);
const ANY_FIGURE = new RegExp(String.raw`(?<![\w.,])${QTY}(?![\w])`, 'g');
const stem = (w) => w.toLowerCase().replace(/ies$/, 'y').replace(/s$/, '');
const JOINING = 'in|for|on|at|by|of|with|when|while|as|is|are|was|were|the|a|an|that|which|ran|run|runs|went|go|goes|failed|passed|and|but|so|across|overall|today|now|then|per|this|these|here|respectively';
const NOUNS = new RegExp(String.raw`^\s*((?:(?!(?:${JOINING})\b)[A-Za-z][\w-]*[ \t\n]*){1,3})`, 'i');
const nounsAfter = (s) => (NOUNS.exec(s) || ['', ''])[1].trim().split(/\s+/).filter(Boolean).map(stem);

// "a mean of 71 for the season", "a mean of 48 was seen": it may not be about the list.
const goesOn = (after, skipNoun) => !(skipNoun ? /^\s*[A-Za-z][\w-]*(?:\s+[A-Za-z][\w-]*)?\s*(?:[^\w\s]|\n\s*\n|$)/ : /^\s*(?:[^\w\s]|\n\s*\n|$)/).test(after);

// The figures of a plain list, or null when it is not one.
function readList(list, named = false) {
  const parts = list.split(/[;]|,(?!\d)|\b(?:and|plus)\b/).map((s) => s.trim()).filter(Boolean);
  while (parts.length && !/\d/.test(parts[0])) parts.shift(); // "In the default run, ..."
  if (parts.length < 2) return null;
  const operands = [];
  let kind = null; // the words after the first figure that has any: "git calls"
  for (const p of parts) {
    const q = ONE_FIGURE.exec(p);
    const n = q && parseQty(q[1]);
    if (!n || (!n.currency && !n.scale && !n.percent && IS_YEAR.test(n.value))) return null;
    if (LABELS.test(p.slice(0, p.length - q[1].length - q[2].length))) return null;
    const words = nounsAfter(q[2]);
    if (words.length) { if (!kind) kind = words; else if (!words.some((w) => kind.includes(w))) return null; }
    operands.push(n);
  }
  if (operands.some((n) => n.percent !== operands[0].percent)) return null;
  if (operands.some((n) => n.scale !== operands[0].scale)) return null; // "3, 5 and 9 million"
  // 1, 2, 3: far more often names than amounts.
  if (!named && !kind && operands.every((n, i) => !n.currency && !n.percent && !n.scale && /^\d+$/.test(n.value) && (!i || Number(n.value) === Number(operands[i - 1].value) + 1))) return null;
  return { operands, kind };
}

function statedInWords(text, work, add) {
  const spans = [];
  const clean = work.replace(/\*\*|__/g, '  ');
  const tokens = (s) => s.match(/\d+(?:[.,]\d+)*/g) || [];
  const found = new Set();
  for (const { met, what, where, first, re } of STATED) {
    for (const m of clean.matchAll(re)) {
      const at = m.indices.groups;
      const inOrAfter = where !== 'before';
      // The paragraph so far, and the sentence.
      const para = Math.max(clean.lastIndexOf('\n\n', m.index) + 1, m.index - 2000, 0);
      const before = clean.slice(para, m.index);
      let from = para;
      for (const b of before.matchAll(/[.!?:]\s+|\n(?=\s*(?:[-*+]|\d+[.)])\s)/g)) from = para + b.index + b[0].length;
      from += /^\s*(?:(?:[-*+]|\d+[.)])\s+)?["“'(]*/.exec(clean.slice(from, m.index))[0].length;
      const [a, b] = inOrAfter ? at.list : [from, m.index];
      const unit = resultUnit(m.groups.unit, []);
      const resultEnd = at.n[1] + (unit ? m.groups.unit.length : 0);
      const start = inOrAfter ? m.index : from;
      const end = where === 'after' ? b : /\b(?:total|altogether|all|average)$/i.test(m[0]) ? m.index + m[0].length : resultEnd;
      const list = clean.slice(a, b);
      if (tokens(list).length < (first ? 1 : 2)) continue; // "a total of 10 files", "an average of 20": nothing to work it out from
      if (found.has(at.n[0])) continue; // already read by an earlier pattern
      // Code, settings and written-out sums are read elsewhere, or listed as bare figures.
      if (!first && /[=<>{}[\]_+]/.test(list)) continue;
      const after = clean.slice(Math.max(end, resultEnd), Math.max(end, resultEnd) + 400);
      const rest = /^(?:[^.!?\n]|\n(?!\s*\n))*/.exec(after)[0];
      const clause = rest.split(/[,;(]/)[0];
      const result = parseQty(m.groups.n);
      if (!result) continue;
      const plain = readList(list, where === 'inside');
      // "24 rooms, with a total of 150 beds": the result counts something else.
      const noun = nounsAfter(clean.slice(at.n[1], at.n[1] + 120));
      const about = new Set((clean.slice(from, a) + list).split(/[^A-Za-z]+/).map(stem));
      const hidden = tokens(text.slice(a, b)).length !== tokens(list).length; // in a link, code or an address
      // "Three runs took 12, 18 and 24 ms": the word only counts the figures.
      const counted = plain && ['', '', 'two|both', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'][plain.operands.length];
      const uncounted = (inOrAfter ? list : before).replace(counted ? new RegExp(`\\b(?:${counted})\\b(?!(?:\\s+[a-z]+){1,3}\\s+of\\s+[$€£]?\\d)`, 'i') : /$^/, '');
      const near = inOrAfter ? clean.slice(from, m.index) : before;
      const doubt = hidden || !plain || result.percent !== plain.operands[0].percent || (what === 'total' && result.percent)
        || (noun.length > 0 && !noun.some((w) => about.has(w)))
        || /[=%|×÷*/^+~≈<>°]/.test(what === 'mean' ? list.replace(/%/g, '') : list) || NUMBER_WORD.test(uncounted) || NOT_ADDING.test(list)
        || (what === 'mean' && (NOT_A_PLAIN_MEAN.test(list) || NOT_A_PLAIN_MEAN.test(near.split(/[.!?]\s|[,;:]/).pop().slice(-40)) || NOT_A_PLAIN_MEAN.test(clause) || /\b(?:weight\w*|pooled|adjusted|trimmed|geometric|harmonic)\b/i.test(rest)))
        || (!first && where !== 'after' && goesOn(after, noun.length > 0 && end === resultEnd && !unit)) || /^\s*(?:[a-z]+\s+)?an?\s/i.test(rest)
        || /\d/.test(rest) || NUMBER_WORD.test(clause) || /\b(?:includ|plus|with|count|per|each|every)/i.test(rest);
      found.add(at.n[0]);
      // For a doubtful list, the first figure of each part: "100 from grade 7, 110 from
      // grade 8". `weak`: that is a guess, only worth showing if it gives the result.
      let operands = plain && plain.operands; let weak = false; let every = null;
      if (!plain) {
        const figures = list.split(/[;]|,(?!\d)|\b(?:and|plus)\b/).map((p) => { const q = p.match(ANY_FIGURE) || []; if (q.length > 1 || (q[0] && LABELS.test(p.slice(0, p.indexOf(q[0]))))) weak = true; return parseQty(q[0] || ''); });
        const flat = (list.match(ANY_FIGURE) || []).map((q) => parseQty(q));
        if (weak && flat.length > 1 && flat.length <= 4) every = flat;
        operands = figures.filter((q) => q && !IS_YEAR.test(q.value));
      }
      add(what === 'mean' ? 'statedMean' : 'statedTotal', start, end, { operands, result, ...(met ? {} : { unproven: true }), earlier: tokens(clean.slice(para, inOrAfter ? m.index : from)).map((t) => t.replace(/,/g, '')),
        ...(doubt ? { doubt: true, weak, every, partial: hidden || NUMBER_WORD.test(list) } : {}) });
      if (!doubt) spans.push([start, end]);
    }
  }
  return spans;
}

// --- arithmetic -------------------------------------------------------------

// Returns [start, end] of every number left over once the claims are read.
function arithmetic(work, add, skip, notProse) {
  // Bold markers are blanked; a single * stays, since it can multiply.
  let prose = work.replace(/\*\*|__/g, '  ');
  const claim = (start, end) => { prose = prose.slice(0, start) + blank(prose.slice(start, end)) + prose.slice(end); };
  const all = (re, fn) => {
    const spans = [];
    for (const m of prose.matchAll(re)) { const s = fn(m); if (s) spans.push(s); }
    for (const [a, b] of spans) claim(a, b);
  };
  const WHEN = String.raw`(?:\s+(?:in|at|during)\s+(?:the\s+)?(?:[A-Z][A-Za-z]*\s+)?(?:\d{4}|Q[1-4](?:\s+\d{4})?))?`;
  const FILL = String.raw`(?:about|around|roughly|approximately|nearly|almost|over)?\s*`;
  const RANGE = String.raw`from\s+${FILL}(${QTY})(${UNIT})${WHEN}\s+to\s+${FILL}(${QTY})(${UNIT})${WHEN}`;
  const PCT = String.raw`(${NUM})\s?(%|percent(?:age points?)?\b|percentage points?\b)`;
  const UP = /\b(?:up|rose|risen|rises?|rising|grew|grown|grows?|growing|growth|increas\w*|climb\w*|jump\w*|gain\w*|surg\w*)\b/i;
  const DOWN = /\b(?:down|fell|fallen|falls?|falling|drop\w*|decreas\w*|declin\w*|reduc\w*|shrank|shrunk|cut|loss|lower\w*)\b/i;
  const direction = (s) => (UP.test(s) ? (DOWN.test(s) ? null : 'up') : DOWN.test(s) ? 'down' : null);
  const change = (m, from, fu, to, tu, pct, sign) => {
    const lead = prose.slice(Math.max(0, m.index - 40), m.index).split(/[.;\n]/).pop();
    add('change', m.index, m.index + m[0].length, {
      from: parseQty(from, fu), to: parseQty(to, tu), percent: pct.replace(/,/g, ''), points: /point/.test(sign),
      direction: direction(m[0]) || direction(lead),
      directionInQuote: !!direction(m[0]),
    });
    return [m.index, m.index + m[0].length];
  };

  // "from A to B, a Z% increase" / "from A to B (up Z%)"
  all(new RegExp(String.raw`\b${RANGE}\s*[,(:;–—-]\s*(?:which is\s+|that is\s+|or\s+)?(?:an?\s+|up\s+|down\s+|by\s+|(?:increase|rise|growth|gain|jump|decrease|drop|decline|fall|reduction|cut|change)\s+of\s+|[+−-])*${FILL}${PCT}(?:\s+(?:increase|rise|growth|gain|jump|decrease|drop|decline|fall|reduction|cut|change))?`, 'gi'),
    (m) => change(m, m[1], m[2], m[3], m[4], m[5], m[6]));
  // "up Z% from A to B"
  all(new RegExp(String.raw`\b(?:by\s+)?${PCT}(?:\s+(?:increase|rise|growth|gain|jump|decrease|drop|decline|fall|reduction|cut))?,?\s+${RANGE}`, 'gi'),
    (m) => change(m, m[3], m[4], m[5], m[6], m[1], m[2]));

  // "X% of Y", with "is / = Z" when the text states one
  all(new RegExp(String.raw`(?<![\d.,])(${NUM})\s?(?:%|percent\b)\s+of\s+(?:the\s+)?(${QTY})(${UNIT})(?:\s*(?:=|≈|,?\s*(?:is|equals|comes to|or|i\.e\.,?)\s)\s*${FILL}(${QTY})(${UNIT}))?`, 'gi'), (m) => {
    let result = m[4] ? parseQty(m[4], resultUnit(m[5], [m[3]])) : null;
    let end = m.index + m[0].length - (m[4] && !(result && result.unit) ? (m[5] || '').length : 0);
    // "40% of 250 is 3 times more" and "50% of 100 or 200 users" state no result.
    if (result && (resultGoesOn(prose, end) || (/\bor\s[^,]*$/i.test(m[0].slice(0, end - m.index)) && !/,\s*or\s/i.test(m[0])))) {
      result = null;
      end = m.index + /^.*?\bof\s+(?:the\s+)?/i.exec(m[0])[0].length + m[2].length + m[3].length;
    }
    add('percentOf', m.index, end, { percent: m[1].replace(/,/g, ''), of: parseQty(m[2], m[3]), result });
    return [m.index, end];
  });

  // "120 of 300 (40%)", "3 out of 4 users (75%)"
  all(new RegExp(String.raw`(?<![\d.,$€£%])(${NUM})\s+(?:out\s+)?of\s+(?:the\s+|all\s+)?(${NUM})(?:[ \t]+[A-Za-z-]+){0,4}\s*\(\s*(?:about\s+|or\s+|~)?(${NUM})\s?(?:%|percent)\s*\)`, 'gi'), (m) => {
    add('share', m.index, m.index + m[0].length, { part: parseQty(m[1]), of: parseQty(m[2]), percent: m[3].replace(/,/g, '') });
    return [m.index, m.index + m[0].length];
  });

  // "110 kg recoverable at $33/kg = $3,630", "12 chairs at $40 each is $480",
  // "$33/kg x 110 kg = $3,630"
  const PRICE = String.raw`([$€£]\s?${NUM}(?:\s?${SCALE}\b|(?:k|K|m|M|bn|B)\b)?)\s*(?:(?:\/|per\s+|an?\s+)\s*([A-Za-z]+)|each\b)`;
  const COMES = String.raw`\s*(?:=|≈|,?\s*(?:is|equals|comes to|totals|for a total of|gives|makes)\s)\s*${FILL}([$€£]\s?${NUM}(?:\s?${SCALE}\b|(?:k|K|m|M|bn|B)\b)?)`;
  const priced = (m, qty, unit, price, per, result) => {
    const end = m.index + m[0].length;
    if (resultGoesOn(prose, end) || /^\s*[/×*+]|^\s*per\b/.test(prose.slice(end, end + 6))) return null;
    add('priced', m.index, end, { qty: parseQty(qty), unit: unit.trim() || null, price: parseQty(price.replace(/\s/g, ' ').replace(/([$€£])\s/, '$1')), per: per || null, result: parseQty(result.replace(/([$€£])\s/, '$1')) });
    return [m.index, end];
  };
  all(new RegExp(String.raw`(?<![\d.,$€£%])(${NUM}(?:\s?${SCALE}\b)?)[ \t]*([A-Za-z]+)(?:,?[ \t\n]+(?!at\b)[A-Za-z-]+){0,6},?\s+(?:at|@|for)\s+(?:(?:an?|the|about|around)\s+)?(?:[A-Za-z-]+\s+){0,5}?${PRICE}${COMES}`, 'g'), (m) => priced(m, m[1], m[2], m[3], m[4], m[5]));
  all(new RegExp(String.raw`(?<![\d.,])${PRICE}\s*[x×*]\s*(${NUM}(?:\s?${SCALE}\b)?)[ \t]*([A-Za-z]*)${COMES}`, 'g'), (m) => priced(m, m[3], m[4], m[1], m[2], m[5]));
  all(new RegExp(String.raw`(?<![\d.,$€£%])(${NUM}(?:\s?${SCALE}\b)?)[ \t]*([A-Za-z]+)\s*[x×*]\s*${PRICE}${COMES}`, 'g'), (m) => priced(m, m[1], m[2], m[3], m[4], m[5]));

  // "3 + 4 + 2 is 9". Additions only: "a 2 x 4 is 10 feet long" is not a sum.
  all(new RegExp(String.raw`(?<![\w.,$€£%])(?<![-+−–×*·÷/=(^][ \t]*)(${QTY}(?:[ \t]*\+[ \t]*${QTY}){1,40})[ \t]+(?:is|makes|gives|comes to|adds up to)[ \t]+(${QTY})(?![\d.,]*\d)`, 'g'), (m) => {
    const end = m.index + m[0].length;
    if (/^\s*(?:[+×*÷/^=]|[-−–]\s*\d|[xX]\s*\d)/.test(prose.slice(end, end + 12)) || resultGoesOn(prose, end)) return null;
    const operands = m[1].split('+').map((q) => parseQty(q));
    const result = parseQty(m[2]);
    if (!result || operands.some((o) => !o)) return null;
    add('equation', m.index, end, { operands, ops: operands.slice(1).map(() => '+'), result, approx: false, resultWord: null });
    return [m.index, end];
  });

  // "A op B [op C ...] = R", the whole chain or nothing: reading only
  // "3 + 4 = 9" out of "2 + 3 + 4 = 9" would invent an error. Capped at 40 steps
  // to keep the scan linear; a longer sum is reported as not read.
  const chain = new RegExp(String.raw`(?<![\w.,$€£%])(${QTY}${UNIT}(?:[ \t]*${OP}[ \t]*${QTY}${UNIT}){1,40})[ \t]*(${EQ})[ \t]*(?:about\s+)?(${QTY})(${UNIT})`, 'g');
  const term = new RegExp(String.raw`(${QTY})(${UNIT})(?:[ \t]*(${OP})[ \t]*)?`, 'gy');
  all(chain, (m) => {
    const lineStart = prose.lastIndexOf('\n', m.index - 1) + 1;
    const lead = prose.slice(lineStart, m.index);
    if (!/^\s*(?:>\s*)*(?:[-+*]|\d+[.)])?\s*$/.test(lead) && /(?:[-+−–×*·÷/(^]|\b[xX])\s*$/.test(lead)) return null;
    // "Pages 10-20 = 11 pages" is a range. A hyphen with no spaces is too
    // ambiguous to subtract.
    if (/\d[-–]\d/.test(m[1])) return null;
    if (/\b0[xX][\dA-Fa-f]/.test(m[1])) return null; // 0x88 is hexadecimal
    const operands = [];
    const ops = [];
    term.lastIndex = 0;
    let t;
    while (term.lastIndex < m[1].length && (t = term.exec(m[1]))) {
      operands.push(parseQty(t[1], t[2]));
      if (t[3]) ops.push(normOp(t[3]));
    }
    if (operands.some((o) => !o) || ops.length !== operands.length - 1) return null;
    const unit = resultUnit(m[4], operands.map((o) => o.unit));
    const result = parseQty(m[3], unit);
    const end = m.index + m[0].length - (unit ? 0 : m[4].length);
    const after = prose.slice(end, end + 12);
    if (/^\s*(?:[+×*÷/^=]|[-−–]\s*\d|[xX]\s*\d)/.test(after) || resultGoesOn(prose, end)) return null; // the right side goes on
    // $2 + 3 = 5$ is maths markup, not dollars.
    if (after[0] === '$' && operands[0].currency === '$' && !result.currency) operands[0].currency = null;
    // `resultWord` is the word after the result when it was not taken as its unit.
    add('equation', m.index, end, { operands, ops, result, approx: m[2] === '≈', resultWord: unit ? null : m[4].trim() || null });
    return [m.index, end];
  });

  const unread = [];
  // A sum with an "=" that nothing above could read. "x = 5" is not a sum.
  for (const m of prose.matchAll(/^[^\n]*[\d)]\s*(?:[-+−–×*·÷/^(]|[xX](?=\s*\d))\s*[$€£(]?\d(?:(?!\.\s|—|;)[^\n=≈]){0,40}=\s*[$€£]?[-−]?\d[^\n]*$/gm)) { skip('equation doomdiff could not read', m.index, m.index + m[0].length); unread.push([m.index, m.index + m[0].length]); }
  for (const [a, b] of unread) claim(a, b);
  // "110 kg recoverable at $33/kg = $3,630"
  all(/(?<![\w.,])[$€£]?\d[^\n=.;]{0,60}(?:\bat\b|@|\bper\b|\/)[^\n=;]{0,40}=\s*[$€£]?\d[\d,.]*/g, (m) => { skip('calculation with a price or rate, not read', m.index, m.index + m[0].length); return [m.index, m.index + m[0].length]; });
  all(/(?<![\w.])[$€£]?\d[\d,.]*\s*%?\s+(?:times|plus|minus|multiplied by|divided by)\s+[$€£]?\d[^.;\n]{0,40}/gi, (m) => { skip('sum written in words, not read', m.index, m.index + m[0].length); return [m.index, m.index + m[0].length]; });

  for (const [a, b] of notProse) claim(a, b);
  return leftoverFigures(prose);
}

// "= 1080p", "= 4:3", "is 3 times more": the number is not the whole result.
const resultGoesOn = (prose, end) => /^(?:[A-Za-z]|:\d|\s*(?:times|x|more|less|fewer|percent|per cent|%|points?|higher|lower|bigger|smaller|larger|of|out of|in)\b)/i.test(prose.slice(end, end + 14));

// Not figures: years, dates, times, versions, list and section numbers, and
// digits inside a name ("GPT-4", "3D", "2nd", "Table 3").
function leftoverFigures(prose) {
  const out = [];
  const re = /(?<![\p{L}\p{N}_#]|\p{L}[-–.']|\d[.,:/])(?:[-−+](?=[$€£\d]))?(?:[$€£]\s?)?\d(?:[\d.,:/–-]*\d)?/gu;
  const SUFFIX = /^(?:\s?%|\s(?:thousand|million|billion|trillion|bn)\b|(?:[kKmMB]|bn|x|ms|s|h|hrs?|min|kg|g|mg|km|cm|mm|[KMGT]B|ft|lb|pp|[+°])(?![\p{L}\p{N}])|(?![\p{L}\p{N}_]))/u;
  const month = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
  for (const m of prose.matchAll(re)) {
    const suffix = SUFFIX.exec(prose.slice(m.index + m[0].length, m.index + m[0].length + 12));
    if (!suffix) continue; // digits inside a name: "3D", "2nd"
    const bare = m[0].replace(/^[-−+]/, '');
    if (/^v?\d+\.\d+\.\d+/.test(bare) || /^\d{1,2}:\d{2}(?::\d{2})?$/.test(bare) || /^\d{1,4}([-/.])\d{1,2}\1\d{1,4}$/.test(bare)) continue; // version, time, date
    const start = m.index;
    const before = prose.slice(Math.max(0, start - 14), start);
    const line = prose.slice(prose.lastIndexOf('\n', start - 1) + 1, start);
    if (!suffix[0] && new RegExp(`^${YEAR}(?:[-–/](?:${YEAR}|\\d{1,2}))?$`).test(bare)) continue;
    if (/^\s*(?:>\s*)*(?:#{1,6}\s*)?$/.test(line) && /^(?:[.)]|\.\d)?\s/.test(prose.slice(start + m[0].length)) && /^(?:[.)]|\s*#)/.test(prose.slice(start + m[0].length))) continue; // "3. Item"
    if (/^\s*#{1,6}\s*$/.test(line)) continue; // "## 3 Results"
    if (/\b(?:figure|fig\.?|table|section|chapter|step|page|part|phase|appendix|level|version|v|no\.?|lines?|rows?|item)\s*$/i.test(before)) continue;
    if (new RegExp(`\\b${month}\\s*$`, 'i').test(before) || new RegExp(`^(?:st|nd|rd|th)?\\s+(?:of\\s+)?${month}\\b`, 'i').test(prose.slice(start + m[0].length))) continue;
    out.push([start, start + m[0].length + suffix[0].length]);
  }
  return out;
}

const normOp = (o) => (/[xX×*·]/.test(o) ? '*' : /[÷/]/.test(o) ? '/' : /[-−–]/.test(o) ? '-' : '+');

// The word after a result is a unit only if it is a known one or an operand
// used it: "= 48 jobs" ends the sentence, "= 305 km" states a unit.
function resultUnit(raw, operandUnits) {
  const u = (raw || '').trim();
  if (!u) return null;
  const one = (s) => s.trim().toLowerCase().replace(/s$/, '');
  if (KNOWN_UNITS.has(u.toLowerCase()) && !/^(?:in|a|s|t|b|v|h|w|l)$/i.test(u)) return u;
  return operandUnits.some((o) => o && one(o) === one(u)) ? u : null;
}

// --- tables with a stated total ---------------------------------------------

const TOTAL = /^(?:grand\s+|overall\s+)?(?:total|totals|sum)\b/i;

const AVERAGE = /^(?:(?:overall|weighted|pooled|simple)\s+)?(?:mean|average|avg\.?|median)\b/i;

// A bulleted list whose last line is a total: "- Nickel: ... = $5,120", then
// "- Total value: $10,150 per tonne". Each line's amount is what follows its last
// "=", or the only figure after its colon.
function listTotals(work, starts, add) {
  const spans = [];
  const lines = work.split('\n');
  const item = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/;
  const amount = (t) => {
    const s = t.replace(/\*\*|__/g, '');
    const eq = /[=≈]\s*([^=≈]*)$/.exec(s);
    const tail = eq ? eq[1] : (/^[^:]{1,80}:\s*(.*)$/.exec(s) || [])[1];
    if (!tail) return null;
    const m = new RegExp(String.raw`^\s*(${QTY})(?![\d,.]*\d)([^\d]*)$`).exec(tail);
    return m ? parseQty(m[1]) : null;
  };
  for (let i = 0; i < lines.length; i++) {
    const m = item.exec(lines[i]);
    if (!m || !TOTAL.test(m[2].replace(/^\*\*|^__/, ''))) continue;
    const values = []; const unread = [];
    let k = i - 1;
    for (; k >= 0; k--) {
      const x = item.exec(lines[k]);
      if (!x || x[1].length !== m[1].length || TOTAL.test(x[2].replace(/^\*\*|^__/, ''))) break;
      const v = amount(x[2]);
      const label = x[2].split(':')[0].replace(/\*\*/g, '');
      if (v) values.unshift({ ...v, line: k + 1, label }); else unread.unshift({ line: k + 1, label, raw: x[2] });
    }
    const total = amount(m[2]);
    if (!total || values.length < 2) continue;
    const name = m[2].replace(/\*\*/g, '').split(':')[0];
    add('table', starts[k + 1], starts[i] + lines[i].length, { sum: 'total', list: true, plain: /^(?:grand |overall )?(?:total|sum)$/i.test(name.trim()) || lines.slice(k + 1, i).every((l) => /[=≈]/.test(l)), header: [], columns: [{ name, values, total: { ...total, line: i + 1 }, unread }], totalLine: i + 1, subtotals: false, weights: false, rowsAfterTotal: 0 });
    for (let n = k + 1; n <= i; n++) spans.push([starts[n], starts[n] + lines[n].length]);
  }
  return spans;
}

function cellsOf(line) {
  const out = [];
  const inner = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  for (const c of inner.split(/(?<!\\)\|/)) out.push(c.replace(/\*\*|__/g, '').trim());
  return out;
}

// Returns the spans of all tables. A table it cannot check is stated, not dropped.
function tables(work, starts, add, skip) {
  const spans = [];
  const lines = work.split('\n');
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].includes('|') || !lines[i].includes('-') || !/^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i]) || !lines[i - 1].includes('|')) continue;
    const header = cellsOf(lines[i - 1]);
    const rows = [];
    let j = i + 1;
    for (; j < lines.length && lines[j].includes('|') && lines[j].trim(); j++) rows.push({ line: j + 1, cells: cellsOf(lines[j]) });
    const span = [starts[i - 1], starts[j - 1] + lines[j - 1].length];
    spans.push(span);
    const numeric = (c) => rows.some((r) => parseQty(r.cells[c] || ''));
    // Rows that sum the others up: a total, an average, or both.
    const kindOf = (r) => (TOTAL.test(r.cells[0] || '') ? 'total' : AVERAGE.test(r.cells[0] || '') ? (/^median/i.test(r.cells[0]) ? 'median' : 'mean') : null);
    const at = rows.findIndex(kindOf);
    if (at <= 0 && rows.some((r) => r.cells.some((c) => /\d/.test(c)))) skip('table with figures but no total or average row, nothing to recompute', ...span);
    for (let k = at; k > 0 && k < rows.length && kindOf(rows[k]); k++) {
      const sum = kindOf(rows[k]);
      const columns = [];
      for (let c = 1; c < header.length; c++) {
        const total = parseQty(rows[k].cells[c] || '');
        if (!total) { if (numeric(c)) skip(`table column "${header[c]}" has figures but no ${sum === 'total' ? 'total' : 'average'} doomdiff could read`, starts[rows[k].line - 1], starts[rows[k].line - 1] + lines[rows[k].line - 1].length); continue; }
        const values = [];
        const unread = [];
        for (const r of rows.slice(0, at)) {
          const v = parseQty(r.cells[c] || '');
          if (v) values.push({ ...v, line: r.line, label: r.cells[0] });
          else unread.push({ line: r.line, label: r.cells[0], raw: r.cells[c] || '' });
        }
        if (values.length) columns.push({ name: header[c], values, total: { ...total, line: rows[k].line }, unread });
      }
      if (columns.length) {
        add('table', ...span, {
          sum, header, columns, totalLine: rows[k].line,
          subtotals: rows.slice(0, at).some((r) => /^sub-?\s?total/i.test(r.cells[0] || '')),
          weights: header.some((h) => /^(?:n|no\.?|number|sample(?: size)?|participants|respondents|weight|count|population)$/i.test(h)) || /weighted|pooled/i.test(rows[k].cells[0]),
          rowsAfterTotal: rows.length - k - 1,
        });
      }
    }
    i = j - 1;
  }
  return spans;
}

module.exports = { extract, parseQty };
