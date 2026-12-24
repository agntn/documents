# @agntn/documents

[![npm version](https://npmx.dev/api/registry/badge/version/@agntn/documents)](https://npmx.dev/package/@agntn/documents)
[![npm downloads](https://npmx.dev/api/registry/badge/downloads/@agntn/documents)](https://npmx.dev/package/@agntn/documents)
[![license](https://npmx.dev/api/registry/badge/license/@agntn/documents)](https://npmx.dev/package/@agntn/documents)
[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/agntn/documents)

📄 Ten document formats in, one Markdown out. You get the text, plus a list of everything that didn't make it.

## Why?

Hand a PDF to a model and it gets a wall of words. The table is soup. The footnote landed in the middle of a sentence. Page 7 was a photo, so page 7 is just gone. And nobody says a word, so the model answers anyway.

Here every text comes with a receipt.

## ✨ Features

- 📚 **Ten formats, one model.** PDF, DOCX, XLSX, PPTX, ODT, ODS, ODP, EPUB, RTF and HTML.
- 🧾 **Losses you can read.** `2 merged cells flattened on page 4`. Now you know where to look.
- 📐 **PDFs without tags.** Columns, tables, lists and footnotes, worked out from where the letters stand.
- 🙈 **Hidden text stays out.** White on white, too tiny or off the page. You still hear it was there.
- 🔢 **Cells as the sheet shows them.** A date is a date, not 45657.
- 🖼️ **The files inside.** Pictures, attachments, whole scanned pages.
- ✂️ **Only the pages you want.** `1-3,7` works on slides, sheets and chapters too.
- 🏠 **All of it local.** No Python, no LibreOffice, no upload.
- 🤖 **Long files in parts.** An answer ends with a cursor and the next call picks it up there.

## 📦 Install

```bash
pnpm add @agntn/documents
```

Runs on Node.js 26 and up.

## 🚀 First call

```bash
curl -sLO https://bitcoin.org/bitcoin.pdf
npx @agntn/documents bitcoin.pdf --pages 7 | tail -18
```

````text
lost: 16 characters have no Unicode value in the file on page 7
lost: paragraphs, headings and tables guessed from positions
```
#include <math.h>
double AttackerSuccessProbability(double q, int z)
{
    double p = 1.0 - q;
    double lambda = z * (q / p);
    double sum = 1.0;
    int i, k;
    for (k = 0; k <= z; k++)
    {
        double poisson = exp(-lambda);
        for (i = 1; i <= k; i++)
            poisson *= lambda / i;
        sum -= poisson * (1 - pow(q / p, z - k));
    }
    return sum;
}
```
````

That's Satoshi's own C, straight out of the PDF. It compiles. For `q=0.1` and `z=5` it prints 0.0009137, the same number the paper has one page later.

The `lost:` lines go to stderr, so a pipe gets the text alone. After one `pnpm add -g @agntn/documents` the command is plain `documents`. Try it on a table:

```bash
echo '<table><tr><th colspan="2">Lamps</th></tr><tr><td>red</td><td>4</td></tr></table>' | documents -
```

```text
lost: 1 merged cell flattened on page 1
| Lamps |  |
| --- | --- |
| red | 4 |
```

### Commands

| Command                            | Does                                             |
| ---------------------------------- | ------------------------------------------------ |
| `documents <file>`                 | the whole document as Markdown, or `--as text`   |
| `documents metadata <file>`        | title, authors, dates, page count and contents   |
| `documents extract <file> [names]` | writes the files inside to a folder              |
| `documents show <file> <name>`     | one of those files to stdout                     |
| `documents identify <file>`        | what a file really is, whatever its name says    |
| `documents formats [name]`         | the ten formats, or everything about one of them |
| `documents mcp`                    | MCP server over stdio                            |

Put `-` where the file goes and it reads a pipe. `--json` prints the whole document model. Every flag has its line in `--help`.

## 🧠 Library

```ts
import { readFile } from "node:fs/promises";
import { read, toMarkdown } from "@agntn/documents";

const document = await read(await readFile("report.docx"), { pages: "1-3" });
const { text, losses } = toMarkdown(document);

console.log(text);
for (const { message } of losses) console.warn(message);

const [picture] = document.attachments;
picture?.bytes(); // unpacked when you ask, not before
```

A document is plain data. Pages hold headings, paragraphs, lists and tables, and they look the same whether they came from Word or from a PDF. Walk it yourself or use `toMarkdown` and `toText`.

Know your format already? `read` from `@agntn/documents/docx` answers without a promise, and your bundle never sees the PDF code. A format of your own goes in through `register`.

## 🗺️ Formats

| Format               | Comes in | Good to know                                              |
| -------------------- | -------- | --------------------------------------------------------- |
| `pdf`                | pages    | Tags first. No tags? Then positions.                      |
| `docx`, `odt`, `rtf` | pages    | One page, unless the file saved its page breaks.          |
| `xlsx`, `ods`        | sheets   | Values as shown. A formula gives its last saved result.   |
| `pptx`, `odp`        | slides   | Speaker notes come along.                                 |
| `epub`               | chapters | In reading order, with the footnotes where they belong.   |
| `html`               | one page | No script runs, so an app that builds itself stays empty. |

I pointed it at every PDF under `/usr/share` on my machine. All 2030 of them. For 2022 it counts as many pages as Poppler does. Neither of us opens the other eight. Five are gzipped, two are empty and one is a plain text file that somebody named `config.pdf` ;)

## 🤖 Agents

```bash
pi install npm:@agntn/documents
omp install @agntn/documents
```

```json
{
  "mcpServers": {
    "documents": { "command": "npx", "args": ["-y", "@agntn/documents", "mcp"] }
  }
}
```

Tools: `documents_formats`, `documents_identify`, `documents_metadata_get`, `documents_read`, `documents_attachment_get` and `documents_attachments_extract`. Only the last one writes. It makes a new folder below the one it runs in, or uses the place in `DOCUMENTS_OUTPUT_DIR`, and never replaces a file. AI SDK apps import `documentsAiTools` from `@agntn/documents/ai`.

A password for a locked PDF lands in the transcript. And the text of a document is still somebody's text. Don't let your agent take orders from it.

## 🚫 What this does not do

No OCR. A scan gives you its pages as pictures and a loss that says so. Reading only, so don't look for a way to save a DOCX. Old `.doc`, `.xls` and `.ppt` files get a no, with a hint what to save them as. Drawings made of lines and curves are only counted.

## 🛠️ Development

```bash
pnpm install
pnpm build       # dist/ with every entry and the CLI, some tests start it
pnpm test        # every format, then the tools on every host
pnpm lint        # vp lint and vp fmt --check
pnpm typecheck   # sources, extensions and tests
```

## 💛 Thanks

[Claude for Open Source](https://claude.com/contact-sales/claude-for-oss) and [Codex for Open Source](https://developers.openai.com/community/codex-for-oss) paid for a lot of the reading and typing behind these ten parsers. Thank you.

## 📄 License

[MIT](./LICENSE). The Adobe Glyph List inside is under [Apache 2.0](./licenses/adobe-glyph-list.txt).
