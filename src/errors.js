'use strict';

// An error the user can act on (bad ref, not a repo, git missing). Printed
// without a stack trace; bin.js exits 2.
class UserError extends Error {}

module.exports = { UserError };
