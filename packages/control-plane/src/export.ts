import { crc32, deflateRawSync } from "node:zlib";
import { isText } from "./aws.ts";

export type Entry = { path: string; body: Uint8Array };

/** A plain zip file. Enough for our own small exports, so no library is needed. */
export function zip(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { path, body } of entries) {
    const name = Buffer.from(path);
    const packed = deflateRawSync(body);
    // Shared by both headers: version 2.0, UTF-8 names, deflate, a fixed date of 1 January 1980, checksum and sizes.
    const common = Buffer.alloc(26);
    for (const [value, at] of [[20, 0], [0x0800, 2], [8, 4], [0x21, 8], [name.length, 22]] as const) common.writeUInt16LE(value, at);
    for (const [value, at] of [[crc32(body), 10], [packed.length, 14], [body.length, 18]] as const) common.writeUInt32LE(value, at);
    const local = Buffer.concat([Buffer.from("PK\x03\x04"), common, name, packed]);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from("PK\x01\x02"), Buffer.from([20, 0]), common, rest, name]));
    parts.push(local);
    offset += local.length;
  }
  const size = directory.reduce((sum, d) => sum + d.length, 0);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06");
  for (const at of [8, 10]) end.writeUInt16LE(entries.length, at);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...directory, end]);
}

/** The library versions an app loads, such as chart.js/4.6.2. */
export const usedLibraries = (files: Entry[]) => [...new Set(files.filter((f) => isText(f.path))
  .flatMap((f) => [...Buffer.from(f.body).toString("utf8").matchAll(/\/_aeppchen\/lib\/([\w.-]+\/[\w.-]+)\//g)].map((m) => m[1]!)))].sort();

const COMPOSE = `services:
  app:
    image: nginx:1-alpine
    ports: ["127.0.0.1:8080:80"]
    volumes: ["./app:/usr/share/nginx/html:ro"]
`;

const readme = (name: string, version: string, libraries: string[]) => `# ${name}

Exported from Aeppchen, version ${version}. The folder \`app\` holds plain HTML, CSS and JavaScript that any web server can
serve. It no longer needs Aeppchen.

## Run it on your computer

With Docker:

    docker compose up

Or with Python:

    python3 -m http.server 8080 --bind 127.0.0.1 --directory app

Then open http://localhost:8080. Opening index.html directly may not work, because browsers block some features for files.

## Host it somewhere else

Copy the contents of \`app\` to the top level of a web address, not into a subfolder.

**The export has no login.** On Aeppchen, the platform decided who can open the app. Anyone who can reach the new address can
read all of its data, so protect it first.

What visitors saved in their own browser is not part of the export.
${libraries.length ? `
## Libraries

Copies are in \`app/_aeppchen/lib\`, with their licences:

${libraries.map((l) => `- ${l.replace("/", " ")}`).join("\n")}
` : ""}`;

export const packageApp = (name: string, version: string, files: Entry[], libraries: string[], libraryFiles: Entry[]) => zip([
  { path: `${name}/README.md`, body: Buffer.from(readme(name, version, libraries)) },
  { path: `${name}/compose.yaml`, body: Buffer.from(COMPOSE) },
  ...files.map((f) => ({ path: `${name}/app/${f.path}`, body: f.body })),
  ...libraryFiles.map((f) => ({ path: `${name}/app/_aeppchen/${f.path}`, body: f.body })),
]);
