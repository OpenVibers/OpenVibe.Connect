'use strict';

const HANDLE = /^[A-Za-z0-9_]{3,24}$/;

// A display name is free text (up to 80 characters): shown after "@" only when it is the same handle with other
// capitals, so "bob" or "Alex Smith" can never pass for someone's handle. Anything else falls back to the handle.
function spelledHandle(name, handle) {
    return typeof name === 'string' && typeof handle === 'string' && HANDLE.test(name)
        && name.toLowerCase() === handle.toLowerCase() ? name : handle;
}

module.exports = { HANDLE, spelledHandle };
