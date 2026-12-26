# Hosted libraries

Every app can load the files in `files/{name}/{version}/` from `/_aeppchen/lib/{name}/{version}/` on its own address.

## Before adding one

Keep this set small. Every library runs inside company apps with access to their data, and can never be removed again once an
app uses it. Add one only if all of this is true:

- Several real company apps need it, and plain JavaScript or a library that is already here will not do.
- Its licence allows it, it is actively maintained, and it has no known security problems.
- It works without `eval` and without loading anything from another site.
- The version has been out for at least 30 days, unless it fixes a security problem. By then, others have usually found a
  faulty or tampered release.
- A maintainer has decided it in a pull request of its own.

## Rules

- **Never change or remove a published version.** Live apps depend on it. Add a new version folder instead, and
  mark the old entry in `libraries.json` as `"replaced": true`, so that it is no longer offered for new apps. The test
  compares every file with the checksums in `libraries.json`.
- Third-party files are exact copies from npm, with their licence next to them.
- To add one, copy its files, add an entry to `libraries.json`, and run `npm test`, which prints the checksum it expects.
