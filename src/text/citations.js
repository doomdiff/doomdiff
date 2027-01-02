'use strict';
// Looks up the citations a document gives. This is the only file in doomdiff
// that uses the network, and it sends citations only: a DOI, an arXiv or PubMed
// id, a web address, or a title with its authors and year. Never the document.
// No model calls.
//
//   DOI     doi.org (does it exist?), then Crossref for the details, then
//           doi.org again for DOIs registered elsewhere (DataCite and others)
//   arXiv   the arXiv export API        PubMed  NCBI eutils
//   title   Crossref search, then who is on the cited pages of that volume
//   link    the address itself
//
// "fabricated" needs proof: an identifier that its own registry says does not
// exist, or cited pages that belong to other articles. A title Crossref cannot find is only "unverifiable", because plenty of
// real books, theses and conference papers are not in Crossref. A title that is
// close but not the same is also left unverified: calling a real paper wrong is
// the worst mistake this file can make.

const fs = require('fs');
const path = require('path');
const pkg = require('../../package.json');

const TIMEOUT = 6000;
const SEARCH_TIMEOUT = 12000; // Crossref searches and lists are much slower than single records
const IN_FLIGHT = 5;
const RETRY_WAIT = 2000; // after a 429, when the service does not say how long
const RETRY_MAX = 10000; // and the longest it is waited for when it does

// What each service asks of anonymous callers. Crossref states its limits in its
// response headers: one request at a time, 5 a second for a DOI, 1 a second for a
// search. arXiv asks for 3 seconds between requests, NCBI for 3 a second.
const GAP = {
  'api.crossref.org': (url) => (/\/works\?|\/journals\?/.test(url) ? 1000 : 200),
  'export.arxiv.org': () => 3000,
  'eutils.ncbi.nlm.nih.gov': () => 340,
};

// The tool and its repository, nothing about the person running it.
const repoUrl = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository && pkg.repository.url;
const USER_AGENT = `doomdiff/${pkg.version}${repoUrl ? ` (+${repoUrl.replace(/^git\+/, '').replace(/\.git$/, '')})` : ''}`;

// --- lookups ----------------------------------------------------------------

// Kept in memory, and in the session's folder when one is given, so nothing is
// fetched twice in a session. Only real answers are kept, never failures.
function openCache(dir = null) {
  const file = dir && path.join(dir, 'citations.json');
  let data = {};
  if (file) try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first use */ }
  return {
    get: (k) => data[k],
    set(k, v) { data[k] = v; },
    save() { if (file) try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); } catch { /* a cache is optional */ } },
  };
}

function lookups({ fetch, cache, timeout, searchTimeout, inFlight, gaps, retryWait = RETRY_WAIT }) {
  const stats = { requests: 0, cached: 0, networkErrors: 0, answered: 0, unreadable: 0 };
  const running = new Map(); // the same address asked for twice at once
  let free = inFlight;
  const queue = [];
  const enter = () => (free > 0 ? (free--, Promise.resolve()) : new Promise((ok) => queue.push(ok)));
  const leave = () => { const next = queue.shift(); if (next) next(); else free++; };

  // One at a time for a service with limits, spaced as it asks. Waiting for a turn
  // is not counted against the lookup's own timeout.
  const lines = new Map(); // host -> the last job in its queue
  const inTurn = (url, job) => {
    const host = new URL(url).hostname;
    if (!gaps[host]) return job();
    const before = lines.get(host) || Promise.resolve();
    const mine = before.then(async () => {
      const started = Date.now();
      try { return { value: await job() }; } finally { lines.set(`${host} next`, started + gaps[host](url)); }
    });
    const spaced = mine.then(() => new Promise((ok) => setTimeout(ok, Math.max(0, lines.get(`${host} next`) - Date.now()))));
    lines.set(host, spaced.catch(() => {}));
    return mine.then((r) => r.value);
  };

  async function once(url, accept, wantBody, limit) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), limit);
    try {
      stats.requests++;
      const r = await fetch(url, { redirect: 'follow', signal: stop.signal, headers: { 'user-agent': USER_AGENT, accept } });
      let body = null;
      if (wantBody) body = await r.text();
      else if (r.body && r.body.cancel) await r.body.cancel().catch(() => {});
      stats.answered++;
      return { status: r.status, body, url: r.url || url, ...(r.status === 429 ? { retryAfter: Number(r.headers.get('retry-after')) * 1000 || 0 } : {}) };
    } catch (e) {
      if (stop.signal.aborted) return { error: 'timeout' };
      return { error: 'network', code: (e.cause && e.cause.code) || e.code || e.name };
    } finally {
      clearTimeout(timer);
    }
  }

  // `reads` says whether a body is the service's own answer. A 200 is not enough: the
  // login page of a hotel's wifi answers every address with one, and taking it for
  // "no such record" would call a real paper invented.
  // "Too many requests": wait as long as the service asks, within reason, and try once
  // more. A host that refuses again is not waited for that long a second time.
  const refusing = new Set();
  async function again(r, url, retry) {
    const host = new URL(url).hostname;
    const wait = refusing.has(host) ? retryWait : Math.max(retryWait, Math.min(r.retryAfter, RETRY_MAX));
    await new Promise((ok) => setTimeout(ok, wait));
    const next = await retry();
    if (next.status === 429) refusing.add(host);
    return next;
  }

  async function get(url, { accept = 'application/json', body = true, slow = false, reads = null } = {}) {
    const limit = slow ? searchTimeout : timeout;
    const hit = cache.get(url);
    // 0.1.1 could save a login page as an answer, so what was saved is checked too.
    if (hit && !(reads && hit.status < 400 && !reads(hit))) { stats.cached++; return hit; }
    if (running.has(url)) { stats.cached++; return running.get(url); }
    const job = inTurn(url, async () => {
      await enter();
      try {
        let r = await once(url, accept, body, limit);
        if (r.error === 'network') r = await once(url, accept, body, limit); // one retry, for network errors
        else if (r.status === 429) r = await again(r, url, () => once(url, accept, body, limit)); // and for being refused
        if (r.error === 'network') stats.networkErrors++;
        if (!r.error && reads && r.status < 400 && !reads(r)) { r = { error: 'unreadable', status: r.status }; stats.answered--; stats.unreadable++; }
        if (!r.error && (r.status < 400 || r.status === 404 || r.status === 410)) cache.set(url, r);
        return r;
      } finally { leave(); }
    });
    running.set(url, job);
    try { return await job; } finally { running.delete(url); }
  }
  return { get, stats };
}

const isJson = (key) => (r) => { const j = json(r); return !!j && typeof j === 'object' && key in j; };
const json = (r) => { try { return JSON.parse(r.body); } catch { return null; } };
// Why a lookup gave no answer, in words for the report.
// A verdict that could change on a rerun always says so. "Could not be reached" and
// "not found" are different facts: the first says nothing about the source.
const TIMED_OUT = 'lookup timed out, rerun may resolve this';
const failed = (r, who) => (r.error === 'timeout' ? `${TIMED_OUT} (${who} did not answer)` : r.error === 'unreadable' ? `${who} could not be reached: something else answered in its place, such as a wifi login page, rerun may resolve this` : r.error ? `${who} could not be reached, rerun may resolve this` : r.status === 429 ? `${who} refused, twice, because of too many requests (429), rerun may resolve this` : `${who} answered with an error (${r.status}), rerun may resolve this`);
const FAILED = { lookup: 'failed' };
const NOT_FOUND = { lookup: 'not found' };
const canChange = (why) => /rerun may resolve this/.test(why || '');

// --- records ----------------------------------------------------------------

const plain = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/\s+/g, ' ').trim();

// Crossref and CSL JSON share these fields.
function fromCsl(m) {
  const first = (x) => (Array.isArray(x) ? x[0] : x) || '';
  const title = plain(first(m.title));
  const sub = plain(first(m.subtitle));
  const years = ['issued', 'published', 'published-print', 'published-online', 'created', 'posted'].map((k) => m[k] && m[k]['date-parts'] && m[k]['date-parts'][0] && Number(m[k]['date-parts'][0][0])).filter(Boolean);
  return {
    title, fullTitle: sub && !title.includes(sub) ? `${title}: ${sub}` : title,
    authors: (m.author || []).map((a) => plain(a.family || a.name || a.literal)).filter(Boolean),
    given: (m.author || []).map((a) => plain(a.given)).filter(Boolean),
    // "created" is when the DOI was registered, which can be decades later.
    years: [...new Set(years)], year: years[0] || null, doi: m.DOI || null, where: plain(first(m['container-title'])) || null,
  };
}

async function byDoi(net, doi) {
  const arxiv = /^10\.48550\/arxiv\.(.+)$/i.exec(doi); // arXiv's own DOIs
  if (arxiv) return byArxiv(net, arxiv[1]);
  const id = encodeURIComponent(doi).replace(/%2F/gi, '/');
  const h = await net.get(`https://doi.org/api/handles/${id}`, { reads: isJson('responseCode') });
  const answer = h.body && json(h);
  if (answer && answer.responseCode === 100) return { missing: true, said: `doi.org: "${doi}" is not registered` };
  if (h.error || !answer || answer.responseCode !== 1) return { unknown: failed(h, 'doi.org') };
  const c = await net.get(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, { reads: isJson('message') });
  let m = !c.error && c.status === 200 ? (json(c) || {}).message : null;
  if (!m && !c.error && c.status === 404) {
    const other = await net.get(`https://doi.org/${id}`, { accept: 'application/vnd.citationstyles.csl+json' });
    m = !other.error && other.status === 200 ? json(other) : null;
    if (!m) return { exists: true, unknown: other.error ? `the DOI exists, but ${failed(other, 'its registry')}` : 'the DOI exists, but its registry gave no title or authors' };
  }
  if (!m) return { exists: true, unknown: failed(c, 'Crossref') };
  return { exists: true, record: fromCsl(m) };
}

async function byArxiv(net, id) {
  const r = await net.get(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`, { accept: 'application/atom+xml', reads: (x) => /<feed[\s>]/.test(x.body) });
  if (r.error || r.status !== 200) return { unknown: failed(r, 'arXiv') };
  const entry = /<entry>([\s\S]*?)<\/entry>/.exec(r.body);
  const title = entry && plain((/<title>([\s\S]*?)<\/title>/.exec(entry[1]) || [])[1]);
  if (!entry || title === 'Error') return { missing: true, said: `arXiv: no paper with the id ${id}` };
  const year = Number((/<published>(\d{4})/.exec(entry[1]) || [])[1]) || null;
  const updated = Number((/<updated>(\d{4})/.exec(entry[1]) || [])[1]) || null;
  return { exists: true, record: { title, fullTitle: title, authors: [...entry[1].matchAll(/<name>([\s\S]*?)<\/name>/g)].map((m) => plain(m[1])), year, years: [year, updated].filter(Boolean), where: 'arXiv', preprint: true } };
}

async function byPubmed(net, id) {
  const r = await net.get(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json&tool=doomdiff&id=${id}`, { reads: isJson('result') });
  if (r.error || r.status !== 200) return { unknown: failed(r, 'PubMed') };
  const m = ((json(r) || {}).result || {})[id];
  if (m && m.error) return { missing: true, said: `PubMed: ${m.error} (id ${id})` };
  if (!m || !m.title) return { unknown: 'PubMed gave an answer doomdiff could not read' };
  const year = Number((/\d{4}/.exec(m.pubdate) || [])[0]) || null;
  return { exists: true, record: { title: plain(m.title), fullTitle: plain(m.title), authors: (m.authors || []).map((a) => a.name.replace(/\s+[A-Z]{1,3}$/, '')), year, years: [year, Number((/\d{4}/.exec(m.epubdate) || [])[0])].filter(Boolean), where: m.fulljournalname || null } };
}

async function byTitle(net, claim) {
  // By title only: a wrong author in the document must not hide the real paper.
  const r = await net.get(`https://api.crossref.org/works?rows=5&select=DOI,title,subtitle,author,issued,published-print,published-online,container-title&query.title=${encodeURIComponent(claim.title.slice(0, 300))}`, { slow: true, reads: isJson('message') });
  if (r.error || r.status !== 200) return { unknown: failed(r, 'Crossref') };
  const items = ((json(r) || {}).message || {}).items || [];
  const ranked = items.map((m) => { const record = fromCsl(m); return { record, like: compare(claim, record) }; })
    .sort((a, b) => b.like.title - a.like.title || b.like.authors - a.like.authors || a.like.yearsApart - b.like.yearsApart);
  return { ranked };
}

// --- who is on those pages? --------------------------------------------------

const journalName = (s) => fold(s).replace(/&/g, ' and ').replace(/^the\s+/, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const pageRange = (p) => { const m = /^\s*(\d{1,6})(?:\s*[-–—]\s*(\d{1,6}))?\s*$/.exec(p || ''); if (!m) return null; const a = Number(m[1]); let b = m[2] ? Number(m[2]) : a; if (b < a && m[2].length < m[1].length) b = Number(m[1].slice(0, m[1].length - m[2].length) + m[2]); return b >= a ? [a, b] : null; };
const NOT_AN_ARTICLE = /^(?:full issue|complete issue|issue information|table of contents|contents|front matter|back matter|front cover|cover|masthead|editorial board|index|abstracts?|author index|subject index|list of|announcements?|program(?:me)?)\b/i;

// Too many articles a year to ever see a whole volume in one request. Named here so
// the answer is the same every time, and no request is wasted finding out.
const GIANTS = new Set(['science', 'nature', 'cell', 'lancet', 'jama', 'bmj', 'new england journal of medicine', 'proceedings of national academy of sciences', 'plos one', 'scientific reports',
  'nature communications', 'physical review letters', 'journal of american chemical society', 'journal of biological chemistry']);
const isGiant = (name) => GIANTS.has(journalName(name).replace(/\bthe /g, '').replace(/ of united states of america$/, ''));

// Looks for positive proof that a cited page range belongs to something else.
// { taken: [articles] }  every one of those pages is in other people's articles
// { here: article }      the cited work is in that volume after all
// { why }                no proof either way: not indexed, gaps, unclear numbering
// { tooLarge: true }     not attempted: the journal is too big to see a volume of
async function onThosePages(net, claim, venue) {
  if (isGiant(venue.journal)) return { tooLarge: true };
  const want = venue.pages;
  let named = [];
  for (const rows of [20, 500]) { // the short list is quick; common names ("Science") need the long one
    const j = await net.get(`https://api.crossref.org/journals?rows=${rows}&query=${encodeURIComponent(venue.journal)}`, { slow: true, reads: isJson('message') });
    if (j.error || j.status !== 200) return { why: failed(j, 'Crossref') };
    const message = (json(j) || {}).message || {};
    named = (message.items || []).filter((x) => journalName(x.title) === journalName(venue.journal) && (x.ISSN || []).length);
    if (named.length || (message.items || []).length < rows) break;
  }
  if (!named.length) return { why: `no journal called exactly "${venue.journal}" was found in Crossref` };
  // The same journal can be listed more than once; two different ones cannot be told apart.
  const issns = new Set(named.flatMap((x) => x.ISSN));
  const same = named.filter((x) => x.counts && x.counts['total-dois'] > 0);
  if (same.length > 1) return { why: `Crossref has ${same.length} journals called "${venue.journal}"` };
  const issn = (same[0] || named[0]).ISSN[0] || [...issns][0];
  const r = await net.get(`https://api.crossref.org/journals/${issn}/works?rows=1000&select=DOI,title,subtitle,author,issued,published-print,volume,issue,page,type&filter=type:journal-article,from-pub-date:${claim.year - 1},until-pub-date:${claim.year + 1}`, { slow: true, reads: isJson('message') });
  if (r.error || r.status !== 200) return { why: failed(r, 'Crossref') };
  const message = (json(r) || {}).message || {};
  const all = (message.items || []).filter((m) => String(m.volume || '').trim() === venue.volume).map((m) => ({ record: fromCsl(m), issue: m.issue ? String(m.issue).trim() : null, pages: pageRange(m.page), page: m.page }));
  if (!all.length) return { why: `Crossref has the journal, but nothing from volume ${venue.volume}` };

  // Is the cited work in the volume, on other pages or under a changed title?
  for (const x of all) {
    const like = compare(claim, x.record);
    if (like.title >= SAME && like.first !== false) return { here: x };
    if (like.title >= DIFFERENT && like.first === true) return { why: `the volume has a similar title by the same author: ${describe(x.record)}` };
  }

  // Without the whole volume, the cited work could be in the part not seen.
  if (message['total-results'] > (message.items || []).length) return { tooLarge: true };

  // Page numbers may start again in each issue. Only compare within one run of
  // numbers: the cited issue, or a whole volume whose articles never overlap.
  const articles = all.filter((x) => x.pages && x.record.authors.length && x.record.title && !NOT_AN_ARTICLE.test(x.record.title) && x.pages[1] - x.pages[0] < 100);
  const inIssue = venue.issue ? articles.filter((x) => x.issue === venue.issue) : [];
  let run = inIssue;
  if (!run.length) {
    // A supplement ("issue 6, part 2") can start again at page 1 inside a volume.
    if (articles.some((x) => x.issue)) return { why: venue.issue ? `Crossref has nothing from issue ${venue.issue} of that volume` : 'the reference gives no issue number, and page numbers can start again within a volume' };
    const sorted = articles.slice().sort((a, b) => a.pages[0] - b.pages[0]);
    if (sorted.some((x, i) => i && x.pages[0] < sorted[i - 1].pages[1])) return { why: 'page numbers start again in each issue, and the issue cannot be matched' };
    run = sorted;
  }
  // Short pieces share their first and last page with their neighbours, so an
  // article Crossref missed can look occupied from both ends. Neighbours overlap it
  // by one page at most. Only articles that run through the cited pages count.
  const near = run.filter((x) => x.pages[0] <= want[1] && x.pages[1] >= want[0]);
  const taken = near.filter((x) => Math.min(x.pages[1], want[1]) - Math.max(x.pages[0], want[0]) >= 1).sort((a, b) => a.pages[0] - b.pages[0]);
  let next = want[0];
  for (const x of taken) if (x.pages[0] <= next) next = Math.max(next, x.pages[1] + 1);
  if (next <= want[1]) return { why: near.length ? 'only some of the cited pages are known to hold other articles' : 'Crossref shows no article on the cited pages' };
  if (near.some((x) => compare(claim, x.record).first === true)) return { why: `another article by the same author is on those pages: ${describe(near.find((x) => compare(claim, x.record).first === true).record)}` };
  return { taken };
}

// --- comparing --------------------------------------------------------------

const fold = (s) => plain(s).normalize('NFKD').replace(/\p{M}/gu, '').replace(/ß/g, 'ss').replace(/ø/gi, 'o').replace(/ł/gi, 'l').toLowerCase();
const FILLER = new Set('a an and the of in on for to from with by at as is are its it or via vs'.split(' '));
// Some registry records have a broken character where an accent was; it is kept
// as "\uFFFD" and matches any letter.
const words = (s) => { const w = fold(s).match(/[\p{L}\p{N}\uFFFD]+/gu) || []; const real = w.filter((x) => !FILLER.has(x)); return real.length ? real : w; };

// "thirty-five" and "35" are the same number.
const ONES = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const digits = (s) => s.replace(new RegExp(`\\b(${TENS.join('|')})(?:[\\s-]+(${ONES.slice(1, 10).join('|')}))?\\b`, 'g'), (_, t, o) => String((TENS.indexOf(t) + 2) * 10 + (o ? ONES.indexOf(o) : 0)))
  .replace(new RegExp(`\\b(${ONES.slice(2).join('|')})\\b`, 'g'), (w) => String(ONES.indexOf(w)));

// One spelling for British and American forms.
const american = (w) => w
  .replace(/^(col|fav|hon|lab|neighb|behavi|endeav|flav|harb|hum|rum|vap|sav|vig|rig|arm|cand|tum)our/, '$1or')
  .replace(/([a-z]{3,})is(e|ed|es|er|ers|ing|ation|ations|ational)$/, '$1iz$2').replace(/([a-z]{2,})ys(e|ed|es|ing)$/, '$1yz$2')
  .replace(/^(cent|theat|fib|lit|met|calib|spect)re(s?)$/, '$1er$2').replace(/^(def|off|lic|pret)ence(s?)$/, '$1ense$2')
  .replace(/^(ag)eing$/, '$1ing').replace(/^(judg|acknowledg|abridg)ement/, '$1ment').replace(/^(program)me(s?)$/, '$1$2')
  .replace(/^([a-z]+[aeiou])ll(ing|ed|er|ers)$/, '$1l$2').replace(/^catalogue/, 'catalog').replace(/^dialogue/, 'dialog').replace(/^sceptic/, 'skeptic').replace(/^grey$/, 'gray');
// "Koerper", "Korper" and "Körper"; "paediatric" and "pediatric".
const forms = new Map();
function spellings(w) {
  let f = forms.get(w);
  if (!f) {
    const base = american(w);
    f = new Set([w, base]);
    for (const x of [w, base]) for (const [re, to] of [[/ae/g, 'e'], [/ae/g, 'a'], [/oe/g, 'e'], [/oe/g, 'o'], [/ue/g, 'u']]) f.add(american(x.replace(re, to)));
    if (forms.size > 5000) forms.clear();
    forms.set(w, f);
  }
  return f;
}
function sameWord(a, b) {
  if (a === b) return true;
  if (a.includes('\uFFFD') || b.includes('\uFFFD')) {
    const [broken, other] = a.includes('\uFFFD') ? [a, b] : [b, a];
    return broken.length > 2 && new RegExp(`^${broken.replace(/\uFFFD+/g, '.{1,2}')}$`, 'u').test(other);
  }
  const A = spellings(a);
  for (const x of spellings(b)) if (A.has(x)) return true;
  return false;
}
// "well-being" and "wellbeing": join neighbours when the other title has them as one.
function joined(x, y) {
  const out = [];
  for (let i = 0; i < x.length; i++) {
    if (i + 1 < x.length && y.some((w) => sameWord(w, x[i] + x[i + 1]))) out.push(x[i] + x[++i]);
    else out.push(x[i]);
  }
  return out;
}
const overlap = (p, q) => {
  if (!p.length || !q.length) return 0;
  const x = joined(p, q); const y = joined(q, p);
  let row = new Array(y.length + 1).fill(0); // longest common subsequence
  for (const w of x) { const next = [0]; for (let j = 0; j < y.length; j++) next.push(sameWord(w, y[j]) ? row[j] + 1 : Math.max(row[j + 1], next[j])); row = next; }
  return (2 * row[y.length]) / (x.length + y.length);
};
const titleParts = (t) => { const s = digits(fold(t)); const m = /^(.*?)\s*(?:[:?]|\s[–—-])\s+(.+)$/.exec(s); return { all: words(s), parts: m ? [words(m[1]), words(m[2])] : [] }; };

// 0 to 1: how much of the two titles is shared, in the same order. Order matters:
// "Occupational stress among secondary school teachers" has 0.80 of its words in
// common with a different title, but only 0.67 in order. Leaving out a subtitle is
// normal, so the part before or after a colon can stand for the whole, if it is at
// least three words long. A title merely contained in a longer one cannot.
function titleOverlap(a, b) {
  const A = titleParts(a); const B = titleParts(b);
  const long = (x) => x.length >= 3;
  return Math.max(overlap(A.all, B.all), ...A.parts.filter(long).map((x) => overlap(x, B.all)), ...B.parts.filter(long).map((y) => overlap(A.all, y)));
}
// "Prospect theory" for "Prospect theory: An analysis of decision under risk": too
// short to trust alone, enough when the author and year agree.
function shortTitle(a, b) {
  const A = titleParts(a); const B = titleParts(b);
  return [[A.parts[0], B.all], [B.parts[0], A.all]].some(([x, y]) => x && x.length && overlap(x, y) === 1);
}

const surnames = (authors) => {
  const s = authors.replace(/,?\s*\bet\s+al\b\.?/i, '').replace(/…|\.\.\./g, ' ');
  // "Smith, J., & Lee, A. B.", "J. Smith and A. Lee", "Smith J, Lee AB"
  return s.split(/\s*(?:,|;|&|\band\b)\s*/).map((p) => p.replace(/(?:^|[\s-])\p{Lu}\.(?=[\s-]|\p{Lu}|$)/gu, ' ').replace(/(?:\p{Lu}\.[\s-]?)+/gu, ' ').replace(/\s\p{Lu}{1,3}$/u, '').trim()).filter((p) => /\p{L}{2}/u.test(p) && !/^(?:Jr|Sr|II|III|IV)$/.test(p));
};

function oneOff(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const [x, y] = [a.slice(i), b.slice(i)];
  return x.slice(1) === y.slice(1) || x.slice(1) === y || x === y.slice(1);
}

function authorOverlap(claimed, real, given = []) {
  const names = surnames(claimed);
  if (!names.length || !real.length) return { share: null, missing: [], first: null };
  const pool = new Set([...real, ...given].flatMap((n) => fold(n).match(/\p{L}{2,}/gu) || []));
  // One slipped letter in a longer name ("Vetterline", "Vetterling") is still that person.
  const has = (n) => (fold(n).match(/\p{L}{2,}/gu) || []).some((w) => pool.has(w) || [...pool].some((q) => sameWord(w, q) || (w.length >= 5 && q.length >= 5 && oneOff(w, q))));
  // First names written out ("Cooley, James W.") are not extra people.
  const missing = names.filter((n) => !has(n));
  return { share: (names.length - missing.length) / names.length, missing, first: has(names[0]) };
}

function compare(claim, record) {
  let title = claim.title ? Math.max(titleOverlap(claim.title, record.title), titleOverlap(claim.title, record.fullTitle)) : null;
  const a = claim.authors ? authorOverlap(claim.authors, record.authors, record.given) : { share: null, missing: [], first: null };
  const years = record.years.length ? Math.min(...record.years.map((y) => Math.abs(y - claim.year))) : null;
  const yearsApart = claim.year ? years : null;
  const agree = a.first === true && a.share >= 0.5 && yearsApart !== null && yearsApart <= 1;
  if (title !== null && title < SAME && agree && shortTitle(claim.title, record.fullTitle)) title = 1;
  return { title, authors: a.share, first: a.first, missing: a.missing, yearsApart, agree };
}

const SAME = 0.85; // this much of the title in common: the same work
const DIFFERENT = 0.5; // less than this: a different one. Between: not decided.

const round = (n) => (n === null ? null : Math.round(n * 100) / 100);
const describe = (r) => `"${r.title}"${r.authors.length ? `, ${r.authors.slice(0, 3).join(', ')}${r.authors.length > 3 ? ' and others' : ''}` : ''}${r.year ? `, ${r.year}` : ''}${r.where ? `, ${r.where}` : ''}`;

// --- what to show for a near miss. None of this decides anything ---------------

// The result nearest to the citation by title, authors and year together. Null when none
// shares an author or has this title: an unrelated paper beside a citation reads as
// evidence against it.
function closestOf(ranked) {
  const score = ({ like }) => (like.title || 0) + 0.5 * (like.authors || 0) + 0.25 * (like.yearsApart === null ? 0 : Math.max(0, 1 - like.yearsApart / 10));
  return ranked.filter(({ like }) => like.title >= SAME || (like.title >= 0.4 && like.authors > 0)).sort((a, b) => score(b) - score(a))[0] || null;
}

// The parts of two titles that do not match, as written, in order: [[cited, real], ...].
function titleChanges(cited, real) {
  const texts = [plain(cited), plain(real)];
  const [A, B] = texts.map((s) => [...s.matchAll(/[\p{L}\p{N}\uFFFD]+(?:['’.-][\p{L}\p{N}]+)*/gu)].filter((m) => !FILLER.has(fold(m[0]))));
  const [a, b] = [A, B].map((x) => x.map((m) => words(digits(fold(m[0]))).join('')));
  const L = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) L[i][j] = sameWord(a[i], b[j]) ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let gap = [[], []];
  const close = () => {
    const same = (g) => fold(g.map((m) => m[0]).join('')).replace(/[^\p{L}\p{N}]/gu, '');
    if (same(gap[0]) !== same(gap[1])) out.push(gap.map((g, k) => (g.length ? texts[k].slice(g[0].index, g[g.length - 1].index + g[g.length - 1][0].length) : '')));
    gap = [[], []];
  };
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    if (i < a.length && j < b.length && sameWord(a[i], b[j])) { close(); i++; j++; } else if (j >= b.length || (i < a.length && L[i + 1][j] >= L[i][j + 1])) gap[0].push(A[i++]);
    else gap[1].push(B[j++]);
  }
  close();
  return out;
}

// 'title ("psychology", not "psychiatry"); year (2011, not 2016)', or null.
function differences(claim, record) {
  const out = [];
  if (claim.title) {
    const [short, full] = [record.title, record.fullTitle].map((t) => titleChanges(claim.title, t));
    const changes = full.length <= short.length ? full : short;
    const said = changes.map(([x, y]) => (x && y ? `"${x}", not "${y}"` : x ? `"${x}" is not in it` : `leaves out "${y}"`));
    if (said.length) out.push(`title (${said.join('; ')})`);
  }
  if (claim.authors) {
    const { missing } = authorOverlap(claim.authors, record.authors, record.given);
    const cited = surnames(claim.authors);
    const uncited = record.authors.filter((r) => authorOverlap(r, cited).missing.length);
    const few = (xs) => `"${xs.slice(0, 3).join(', ')}${xs.length > 3 ? ` and ${xs.length - 3} more` : ''}"`;
    if (!record.authors.length) out.push('author (its record names none)');
    else if (missing.length) out.push(`author (${few(missing)}${uncited.length ? `, not ${few(uncited)}` : ' is not on it'})`);
  }
  if (claim.year && record.years.length && !record.years.includes(claim.year)) out.push(`year (${claim.year}, not ${record.years.reduce((a, b) => (Math.abs(b - claim.year) < Math.abs(a - claim.year) ? b : a))})`);
  return out.length ? out.join('; ') : null;
}

// Does the record an identifier points at match what the document says about it?
function judge(claim, record) {
  const like = compare(claim, record);
  const scores = { title: round(like.title), authors: round(like.authors), yearsApart: like.yearsApart };
  const got = describe(record);
  const wrong = (why) => ({ verdict: 'mismatch', why, got, scores });
  const unsure = (why) => ({ verdict: 'unsure', why, got, scores });
  if (like.title === null && like.authors === null) return { verdict: 'match', got, scores };
  // Same first author and year: perhaps retitled, translated, or a sister paper.
  // Not enough to accuse anyone.
  if (like.title !== null && like.title < SAME && like.agree) return unsure('the author and year match, but the title is different');
  if (like.title !== null && like.title < SAME && shortTitle(claim.title, record.fullTitle)) return unsure('the title matches without its subtitle, but the author and year do not confirm it');
  if (like.title !== null && like.title < DIFFERENT) return wrong('it leads to a different title');
  if (like.title !== null && like.title < SAME) return unsure('the title it leads to is similar but not the same');
  if (like.authors !== null) {
    if (like.authors === 0) return wrong('the title is right but none of the authors are');
    if (like.first === false || like.authors < 0.5) return wrong(`the title is right but these authors are not on it: ${like.missing.join(', ')}`);
    if (like.missing.length) return unsure(`these authors are not on it: ${like.missing.join(', ')}`);
  }
  if (like.yearsApart > 1 && !record.preprint) return unsure(`the year is ${like.yearsApart} years off`);
  return { verdict: 'match', got, scores };
}

// --- links ------------------------------------------------------------------

// Addresses on this computer or a private network are nobody else's business.
function isPrivate(url) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return true; }
  return !host.includes('.') || /^(?:127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host) || host.startsWith('[') || /\.(?:local|internal|lan|home|test|localhost|invalid)$/.test(host) || /^(?:www\.)?example\.(?:com|org|net)$/.test(host);
}

// --- all of it --------------------------------------------------------------

/**
 * @param extracted what extract() returned
 * @returns findings {label, line, quote, stated, correct, why, scores?}[],
 *   checked {line, quote, got, scores?}[], notChecked {reason, label?, line, quote, got?, differs?, scores?, lookup?}[],
 *   inText: in-text citations answered by their reference,
 *   network {requests, cached, unreachable, offline}
 */
async function checkCitations(extracted, { offline = false, fetch = globalThis.fetch, cache = openCache(), timeout = TIMEOUT, searchTimeout = SEARCH_TIMEOUT, inFlight = IN_FLIGHT, gaps = GAP, retryWait = RETRY_WAIT } = {}) {
  const findings = []; const checked = []; const notChecked = [];
  const net = lookups({ fetch, cache, timeout, searchTimeout, inFlight, gaps, retryWait });
  const items = extracted.items;
  const cites = items.filter((i) => i.kind === 'citation');
  const refs = cites.filter((c) => c.form === 'reference');
  const ids = items.filter((i) => ['doi', 'arxiv', 'pmid', 'link'].includes(i.kind));
  const quoteOf = (i) => i.quote.replace(/\s+/g, ' ').trim();
  const at = (i) => ({ line: i.line, quote: quoteOf(i) });

  // An identifier inside a reference belongs to it. An in-text citation belongs
  // to the reference it matches, and is answered there.
  const owner = new Map();
  for (const id of ids) { const c = refs.find((r) => id.start >= r.start && id.end <= r.end + 1); if (c) owner.set(id, c); }
  const firstWord = (c) => (fold(surnames(c.authors)[0] || c.authors).match(/\p{L}{2,}/gu) || []).pop();
  const listed = (c) => refs.find((r) => r.year === c.year && (fold(r.authors).match(/\p{L}{2,}/gu) || []).includes(firstWord(c)));

  let inText = 0; // in-text citations answered by the reference they match
  const jobs = [];
  for (const c of cites) {
    if (c.form !== 'reference') {
      const r = listed(c);
      if (r) { inText++; continue; }
      if (!c.title) {
        notChecked.push({ label: 'unverifiable citation', reason: refs.length ? 'cited in the text, but not in the reference list' : 'gives no title, so there is nothing to look up', ...at(c) });
        continue;
      }
    }
    jobs.push({ item: c, claim: { title: c.title, authors: c.authors, year: c.year }, ids: ids.filter((i) => owner.get(i) === c) });
  }
  for (const i of ids) if (!owner.has(i)) jobs.push({ item: i, claim: {}, ids: [i] });

  // `lookup` is 'failed' when no usable answer came back, 'not found' when the service
  // answered and its search did not turn the source up, and absent when neither is what happened.
  const cannot = (job, reason, more = {}) => notChecked.push({ label: 'unverifiable citation', reason, ...at(job.item), ...more });
  const find = (job, label, stated, correct, why, scores) => findings.push({ label, ...at(job.item), stated, correct, why, ...(scores ? { scores } : {}) });
  const pass = (job, got, scores) => checked.push({ ...at(job.item), got, ...(scores ? { scores } : {}) });

  const differ = (job, record) => { const d = differences(job.claim, record); return d ? { differs: d } : {}; };
  const evidence = (job, x) => ({ got: `${describe(x.record)}, DOI ${x.record.doi}`, ...differ(job, x.record), scores: { title: round(x.like.title), authors: round(x.like.authors), yearsApart: x.like.yearsApart } });

  // Is the claimed work real under another identifier, or with none given?
  async function search(job) {
    const r = await byTitle(net, job.claim);
    if (r.unknown) return r;
    const good = r.ranked.find((x) => x.like.title >= SAME && x.like.first !== false && (x.like.authors === null || x.like.authors >= 0.5) && (x.like.yearsApart === null || x.like.yearsApart <= 1));
    // A similar title by the same author in the same year: probably this paper,
    // cited loosely. Never a reason to accuse.
    const near = r.ranked.find((x) => x.like.agree && x.like.title >= 0.4);
    // `best` decides, by title alone, as it always has. `shown` is only for the reader.
    return { good: good || null, near: near || null, best: r.ranked[0] || null, shown: closestOf(r.ranked.filter(near ? (x) => x.like.agree : r.ranked[0] && r.ranked[0].like.title >= SAME ? (x) => x.like.title >= SAME : () => true)) };
  }

  async function run(job) {
    const strong = job.ids.filter((i) => i.kind !== 'link');
    const links = job.ids.filter((i) => i.kind === 'link');
    for (const id of strong) {
      const named = id.kind === 'doi' ? `DOI ${id.doi}` : id.kind === 'arxiv' ? `arXiv ${id.id}` : `PubMed ${id.pmid}`;
      const r = await (id.kind === 'doi' ? byDoi(net, id.doi) : id.kind === 'arxiv' ? byArxiv(net, id.id) : byPubmed(net, id.pmid));
      if (r.missing) {
        const s = job.claim.title ? await search(job) : {};
        if (s.good) return find(job, 'mismatched citation', named, `${describe(s.good.record)}, DOI ${s.good.record.doi}`, `the paper is real, but the identifier is not: ${r.said}`, { title: round(s.good.like.title), authors: round(s.good.like.authors), yearsApart: s.good.like.yearsApart });
        // The identifier is certainly false. Whether the paper is too is not known yet.
        if (s.unknown) return find(job, 'mismatched citation', named, 'no such record', `${r.said}. Whether the paper itself exists is not known: ${s.unknown}`);
        return find(job, 'fabricated citation', named, 'no such record', job.claim.title ? `${r.said}, and Crossref's search did not find this title and author` : r.said);
      }
      if (!r.record) return cannot(job, r.unknown, canChange(r.unknown) ? FAILED : {});
      const v = judge(job.claim, r.record);
      if (v.verdict === 'match') return pass(job, v.got, v.scores);
      if (v.verdict === 'unsure') return cannot(job, `${named}: ${v.why}`, { got: v.got, ...differ(job, r.record), scores: v.scores });
      const s = v.scores.title !== null && v.scores.title < DIFFERENT ? await search(job) : {};
      return find(job, 'mismatched citation', job.claim.title ? `"${job.claim.title}", ${job.claim.authors}` : job.claim.authors, `${named} is ${v.got}`, s.good ? `${v.why}; the cited paper is real, at DOI ${s.good.record.doi}` : s.unknown ? `${v.why}. Whether the cited paper exists elsewhere is not known: ${s.unknown}` : v.why, v.scores);
    }

    if (job.item.kind === 'citation' && job.claim.title) {
      const s = await search(job);
      if (s.unknown) return cannot(job, s.unknown, FAILED);
      if (s.good) return pass(job, `${describe(s.good.record)}, DOI ${s.good.record.doi}`, { title: round(s.good.like.title), authors: round(s.good.like.authors), yearsApart: s.good.like.yearsApart });
      const b = s.best;
      const more = s.shown ? evidence(job, s.shown) : {};
      if (s.near) return cannot(job, 'Crossref has a similar title by the same author in the same year', more);
      const v = job.item.venue;
      if (v && v.volume && v.pages && v.pages[1] > v.pages[0]) {
        const p = await onThosePages(net, job.claim, v);
        const cited = `pages ${v.pages[0]}–${v.pages[1]} of ${v.journal}, volume ${v.volume}`;
        if (p.here) return cannot(job, `the paper is in that volume, but on page ${p.here.page || '(none given)'}`, { got: `${describe(p.here.record)}, DOI ${p.here.record.doi}`, ...differ(job, p.here.record) });
        if (p.taken) {
          return find(job, 'fabricated citation', cited, p.taken.map((x) => `"${x.record.title}", ${x.record.authors.slice(0, 2).join(' and ')}${x.record.authors.length > 2 ? ' and others' : ''}, pages ${x.pages[0]}–${x.pages[1]}, DOI ${x.record.doi}`).join('; '), 'those pages belong to other articles, and Crossref\'s search did not find this title and author', b ? { title: round(b.like.title), authors: round(b.like.authors), yearsApart: b.like.yearsApart } : undefined);
        }
        if (p.tooLarge) return cannot(job, `page check not attempted: ${v.journal} publishes too much for doomdiff to see a whole volume. Crossref's title search did not find this paper`, { ...more, ...NOT_FOUND, tooLarge: true });
        if (canChange(p.why)) return cannot(job, `${p.why}. Crossref's search did not find this title and author, and who is on the cited pages is still unknown`, { ...more, ...NOT_FOUND });
        return cannot(job, `Crossref's search did not find this title and author, and its pages could not settle it: ${p.why}`, { ...more, ...NOT_FOUND });
      }
      if (b && b.like.title >= SAME) {
        const { like, record } = s.shown;
        const off = [like.first === false || (like.authors !== null && like.authors < 0.5) ? (record.authors.length > 1 ? 'different authors' : 'a different author') : null, like.yearsApart > 1 ? 'a different year' : null].filter(Boolean);
        return cannot(job, `Crossref has this title, but with ${off.join(' and ') || 'other details that differ'}`, more);
      }
      cannot(job, 'no DOI is given, and Crossref\'s search did not find this title. It may be invented, or just not in Crossref', { ...more, ...NOT_FOUND });
    } else if (job.item.kind === 'citation') cannot(job, 'gives no title doomdiff could read, so there is nothing to look up');

    for (const l of links) await link(l);
  }

  const nameless = [];
  const answeredLinks = []; // judged once everything else is in
  async function link(l) {
    const job = { item: l };
    if (isPrivate(l.url)) return cannot(job, 'a private, local or example address, not looked up');
    const r = await net.get(l.url.replace(/#.*$/, ''), { accept: 'text/html,*/*', body: false });
    // Is the site gone, or is this computer offline? Known once everything else is in.
    if (r.error === 'network' && r.code === 'ENOTFOUND') return void nameless.push(job);
    if (r.error) return cannot(job, failed(r, 'the site'), FAILED);
    answeredLinks.push(() => settle(job, l, r));
  }
  function settle(job, l, r) {
    // Something is answering in the place of real services, so this may be its page too.
    if (net.stats.unreadable) return cannot(job, failed({ error: 'unreadable' }, 'the site'), FAILED);
    if (r.status === 404 || r.status === 410) return find(job, 'dead link', l.url, `the site answered ${r.status}`, r.status === 410 ? 'the page was removed' : 'the page was not found');
    if (r.status >= 400) return cannot(job, `the site refused an automated check (${r.status}); the page may be fine`, FAILED);
    return pass(job, `answered ${r.status}${r.url.replace(/\/$/, '') !== l.url.replace(/#.*$/, '').replace(/\/$/, '') ? `, redirected to ${r.url}` : ''}`);
  }

  if (offline) for (const j of jobs) cannot(j, 'not looked up (--offline)');
  else {
    await Promise.all(jobs.map((j) => run(j).catch((e) => cannot(j, `the lookup failed: ${String(e.message).slice(0, 100)}`, FAILED))));
    for (const judgeLink of answeredLinks) judgeLink();
    for (const job of nameless) {
      if (net.stats.answered > 0) find(job, 'dead link', job.item.url, 'the site does not exist', 'its name could not be found');
      else cannot(job, failed({ error: 'network' }, 'the site'), FAILED);
    }
    cache.save();
  }
  const unreachable = !offline && net.stats.networkErrors > 0 && net.stats.answered === 0;
  if (unreachable) for (const n of notChecked) if (/could not be reached/.test(n.reason)) n.reason = 'the network could not be reached, rerun may resolve this';
  for (const n of notChecked) if (canChange(n.reason)) n.canChange = true;
  for (const f of findings) if (canChange(f.why)) f.canChange = true;
  const order = (a, b) => a.line - b.line || (a.quote < b.quote ? -1 : a.quote > b.quote ? 1 : 0);
  for (const list of [findings, checked, notChecked]) list.sort(order);
  return { findings, checked, notChecked, inText, network: { ...net.stats, unreachable, offline } };
}

module.exports = { checkCitations, openCache, onThosePages, lookups, fromCsl, titleOverlap, compare, authorOverlap, surnames, judge, isPrivate, closestOf, differences, USER_AGENT };
