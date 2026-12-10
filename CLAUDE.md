# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Mino is a local Markdown editor and reader for macOS on Apple Silicon — it also reads and edits plain text and source files and reads PDFs — that is offline by default (the optional AI assistant is the only feature that uses the network, and only after the user turns it on), built with Tauri 2 (Rust), React 19, TypeScript, and Milkdown/Crepe. The toolchain must be arm64: Node ≥22 (`.nvmrc` pins 22.23.2), Rust, and the Xcode Command Line Tools.

## Commands

```sh
npm ci --no-audit --no-fund                       # install from the lockfile
npm run archcheck                                 # confirm Node, Rust, and Tauri CLI are arm64
npm run typecheck                                 # tsc --noEmit
npm run test                                      # all Vitest tests
npx vitest run tests/link-safety.test.ts          # one test file
npx vitest run -t "test name"                     # tests matching a name
cargo test --lib --manifest-path src-tauri/Cargo.toml              # all Rust tests
cargo test --lib --manifest-path src-tauri/Cargo.toml atomic_write # Rust tests matching a filter
cargo check --locked --offline --manifest-path src-tauri/Cargo.toml
npm run tauri -- dev                              # desktop app with Vite on 127.0.0.1:1420
node scripts/generate-font-table.mjs --check      # the generated font files match the installed font packages
node scripts/perf-baseline.mjs out.json           # timings and bundle sizes to compare before and after a change (run npm run build first)
./build.sh                                        # clean release build and package; never changes the version
./start.sh                                        # development: npm run tauri -- dev (installs npm deps if missing, checks arm64 and port 1420)
./clean.sh                                        # remove all build output (dist, dist-package, src-tauri/target, generated schemas, Vite cache, Symbols/) and old mino-* test folders in the temp directory; keeps node_modules unless --deps; --dry-run only lists
./install.sh                                      # build.sh, install to /Applications and open it, then clean.sh; no version change, commit, tag or push
```

There is no linter configured. `./start.sh` exits if port 1420 is taken. `./build.sh` deletes the previous bundle, `dist`, ZIP, and `dist-package/manifest.json` but keeps Cargo caches, and its output is an app at `src-tauri/target/release/bundle/macos/Mino.app`, not notarized, and signed with the local certificate in the folder `JARVIS_CODESIGN_DIR` names (imported into the login keychain when missing; without the variable it stays ad hoc), so the keychain keeps trusting a rebuilt app with the AI keys. `./install.sh` asks a running Mino to quit, replaces `/Applications/Mino.app`, and its final `clean.sh` removes all of `src-tauri/target`, so don't run it during native acceptance unless you mean to replace the installed app. The version lives in `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, and `crates/remote-protocol/Cargo.toml`, and they must agree (`tests/version-consistency.test.ts`).

`npm run dev` serves the UI alone in a browser, where `isTauri()` is false and no Rust commands exist.

## Architecture

### Frontend and backend boundary

- `src/app/useDocumentWorkspace.ts` is the single orchestrator. It holds tabs, session state, menu handling, and nearly every `invoke`/`listen` call (binary helpers are in `src/app/binary.ts`). `src/app/App.tsx` only lays out `src/app/components/`, and any name a component uses must be in the hook's final `return`. Feature modules under `src/features` and `src/core` have no IPC of their own.
- Any state change runs the whole hook, so what changes many times a second stays out of its state (a streaming AI answer lives in `AiStream`). The hook's return goes through `useStableFunctions` (`src/app/stable.ts`): handlers keep one identity and call the latest closure, which lets the `memo` components (file sidebar, outline, tab bar, status bar) skip renders. A `memo` component names the fields it reads in its `…Keys` list; add a field there when the component starts using it. A function called while rendering whose result depends on state must be listed in `STABLE_EXCEPT`, as `t` is.
- The hook must not call the synchronous Markdown parsers (`imageUrlsIn`, `rewriteImageUrls`, `hydrateMarkdown`): they parse the whole document on the main thread. Use the `…Async` versions in `analysisClient.ts`; `tests/main-thread-parsing.test.ts` checks this.
- The webview has no filesystem or network plugin permissions (`src-tauri/capabilities/main.json`, CSP in `tauri.conf.json`). All disk access goes through custom commands.
- To add a command, implement it in the relevant Rust module, register it in `generate_handler!` in `src-tauri/src/lib.rs`, and call it from `useDocumentWorkspace.ts`. Commands that touch files, hashes, or images use `#[tauri::command(async)]`, and native menu changes must run on the main thread.
- Commands return bare string error codes such as `OUT_OF_SCOPE` or `CONFLICT`. Each starts with `crate::require_workspace_window(&window)?`.
- Document windows are labeled `main` or `workspace-*`. A new window pattern must be allowed in both the capabilities file and `is_workspace_window` in `lib.rs`. Settings are a window of their own, labeled `settings` (`windows.rs`), so they can sit on another display: it holds no document, runs `useSettingsWindow.ts` instead of the workspace hook, and may call only the commands that start with `require_app_window` (settings, the font list, the AI configuration). A change made there reaches the document windows through the `settings-changed` broadcast. The dialog over the document remains for the browser preview and as a fallback.
- The native menu is built in `lib.rs` and emits `menu-action` to the focused window. Menu labels are localized in `native_menu.rs`, separately from the frontend strings in `src/app/i18n.ts`, so language changes touch both.

### Path authority

The frontend never supplies arbitrary paths for reading or writing. Rust stores (`DocumentStore`, `WorkspaceStore`, `SnapshotStore`, `IntentStore`) map opaque tokens to paths granted by a system dialog, drag-and-drop, or a Finder open. Symlinks and paths outside the granted scope are rejected. Keep new file operations behind these grants. A file is open in one tab of one window only: each document grant records the window that shows it (`holder`), a newly opened token is claimed with `claim_document`, and a window's grants, folders and draft claims are released when it is destroyed.

### Document pipeline

1. `prepareMarkdown` in `src/core/markdown/codec.ts` runs `analyzeMarkdown`, which chooses `visual` or `source-protected` mode. Documents over 2 MiB or with syntax that can't round-trip safely (math, directives) are source-protected, shown as a sanitized preview with a raw source editor, and saved unchanged.
2. In visual mode, front matter, BOM, newline style, and the trailing newline are recorded. `composeVisualMarkdown` restores them on save, so byte fidelity depends on that pair staying in sync.
3. `EditorAdapter` wraps Crepe. Editor transactions are the source of truth for the body, so React must not hold a controlled copy of it or rebuild the editor on keystrokes. Custom input handling must respect IME composition.
4. `src/features/document/session.ts` is a pure state machine. `revision` and `savedRevision` determine dirtiness, and save tickets carry `generation` so results from a replaced document are ignored and edits made during a save stay dirty.

### Saving and images

- `save_document` compares `expected_revision` (a SHA-256 of disk bytes) to detect conflicts, and writes through `src-tauri/src/fs/atomic_write.rs`. That module has `#[cfg(test)]` fault injection that covers failures before commit. Each replaced version is kept as a hidden `.mino-backup-<name>-<hash>.bak` beside the file; after a successful commit only that latest one stays. The app's own records are written with `replace_record`.
- Local images display through the `mino-asset` URI scheme, which rechecks the grant per request. Binary uploads go through `stage_binary` (`staging.rs`), and commands receive staged references rather than bytes.
- Images added in the editor stay pending in `EditorAdapter` until save. They are then uploaded with the document, written to `assets/` beside it by `fs/asset_directory.rs`, and returned as rewritten relative references.
- Unsaved edits are debounced into drafts in the app data directory (`drafts.rs`).

### Reading styles and fonts

- The sixteen reading styles are data in `src/features/reading/styles.ts`; `css.ts` generates the CSS for the editor, the preview, HTML export and print from them, so a look changes in one place. Layouts (`layouts.ts`: standard, academic, official, technical, typewriter) are chosen apart from the paper: the app selects one by `data-layout` on `<html>`, an export carries only its own rules; `settings.rs` repeats the IDs. GitHub alerts (`> [!NOTE]`) are found by `core/markdown/alerts.ts`, drawn in the editor by decorations only (`editor/alerts.ts`) and styled by `alertCss.ts`; the document stays a block quote, and `markdownStringify.ts` keeps the marker unescaped (as it does a lone `[TOC]`, which `core/markdown/toc.ts` turns into the contents in the preview and exports). The same plumbing carries the quote style (`data-quote`), the paper ruling, Chinese emphasis and focus mode (`data-focus`, editor only); Western serif faces have a second registration, `<name> CJK`, sized for Chinese documents by `generate-font-table.mjs`. The entry chunk is within about 1 KB of its budget: load new shell code lazily. The chrome (sidebar, tab bar, desk) is gray tinted lightly toward the paper (`CHROME_TINT`), its text stays neutral, and the page and the accent carry the style's color. There is no system title bar on macOS (`titleBarStyle: Overlay`): the traffic lights sit on the app's top row, `data-tauri-drag-region` marks its empty parts, and the window's light or dark appearance follows the style, not the system. `settings.rs` repeats the style IDs and the legacy-ID map, and a test compares the two.
- Code colors are schemes in `src/features/reading/codeColors.ts` (`codeColors` in the settings; `settings.rs` repeats the IDs and a test compares them). A scheme only sets `--syntax-<role>`; `codePalette` fits each color to the style's code background, so add a scheme as a day and a night palette and never give it a background. `custom` is the user's own colors (`codeCustomColors`, day and night apart), used as picked; both sides let only known roles and `#rrggbb` values through, and the object is replaced, never changed in place, because settings are saved by comparing references. The roles are in `syntaxRoleNames.ts`, and `syntaxRoles.ts` maps CodeMirror's tags onto them for the editor, the preview and exports alike.
- Switching style, font or texture strength only changes `data-theme` and CSS variables on `<html>`. It must not rebuild the editor.
- Paper textures are layered PNG tiles generated by `scripts/generate-paper-textures.mjs` (`--check` verifies them); edit the script, not the images. The app draws them from their files (`?url`); an export reads the layers of its style through `read_app_asset` and inlines them, so an exported page still loads nothing.
- Fonts are offered in `src/features/reading/fonts.ts`. The `@font-face` rules of the bundled ones are the generated `bundledFonts.css`, and the same faces as data are `fontTable.ts`, read through `fontFaces.ts` only by exports; `scripts/generate-font-table.mjs` writes both (`--check` verifies them), so run it after changing a font package. Chinese and Western fonts are chosen separately (`cjkFont`, `latinFont`), and code has its own monospace font (`codeFont`, which sets `--code-font` for code blocks, source files and the source editor); `sys:<family>` names a font installed on the Mac, listed by `list_system_fonts`, and its name is validated in both TypeScript and Rust before it reaches CSS. Only fonts whose license allows redistribution are bundled; `doc/licenses/bundled-font-licenses.tsv` and each folder under `src/assets/fonts/` record the source and license.
- A mostly-Western document (`dominantScript` in `script.ts`) gets Western layout through the same CSS variables.
- Mermaid diagrams take a look from `src/features/diagrams/looks.ts`, and within a look the user may change the color scheme (or set five colors of their own), the label font, the edges and, for the hand-drawn looks, the fill; `settings.rs` repeats the IDs and a test compares them. `diagramTone` works every color out of the reading style, the look and the scheme. Mermaid always draws the plain diagram, and `finished` in `mermaid.ts` completes it in the document, where shapes can be measured: `sketch.ts` redraws the hand-drawn looks with rough.js (marker over a wash, pencil, chalk, fountain pen), `dress.ts` makes the architecture cards and the console and lays the board some looks sit on. The outlines of the hand-drawn looks are made in `sketch.ts` itself (`handOutline`, `handEllipse`, `handLine`): sides bow and waver and corners stray, from seeds fixed by each shape's place, so a redraw is identical. A diagram always fits the width it is given, on the page and in every export, and never scrolls sideways; in reading mode a click opens it fitted to the window in `ZoomViewer`, and a pinch zooms the page through `pinchZoom.ts`, which writes a CSS variable and never touches React state. Check how a look draws in WebKit, which is what the app uses; Chrome renders SVG filters and thin strokes differently. `icons.ts` adds what Mermaid lacks: `:name:` in a label is a Lucide icon from the bundled set (the name is swapped for a private-use character before Mermaid lays the diagram out and the icon is drawn over it afterwards), and cloud, burst and bare-text nodes are remarks. The two hands (Long Cang, a running script, and Ma Shan Zheng, a brush-written regular script) are offered for diagrams and for reading; an export embeds the subsets the diagrams' own text needs. The app shell imports only `colorKey.ts`; the looks and the diagrams page of the settings load on demand.

### Other formats: text, source files, PDF

- `src-tauri/src/file_kinds.rs` is the only list of supported extensions and decides what a file is opened as (`markdown`, `text`, `code`, `pdf`); `src/features/document/kinds.ts` repeats it and a test compares the two, as does one for `fileAssociations` in `tauri.conf.json`. Content is checked too: binary data behind a supported extension is `UNSUPPORTED_FORMAT`.
- Text is decoded by `text_encoding.rs` (UTF-8, UTF-16, GB18030, Big5 and what `chardetng` guesses) and written back in the encoding the grant recorded. `UNENCODABLE` means the user must agree to UTF-8 first; never write a lossy file.
- A text, source or PDF document has `kind` set and `mode: 'source-protected'`; it never reaches Crepe or the Markdown analysis. Text and source files are read through their own renderers (`src/features/text/`, run in the analysis worker, output escaped with a fixed set of tags) and edited in `SourceEditor`. Keep Markdown-only paths (`switchToVisual`, snapshots, asset handling) guarded by `kind === 'markdown'`.
- A PDF is read-only and rendered by `pdfjs-dist` (`src/features/pdf/`, loaded only when one is opened). Its bytes come through `read_document_range`, which rechecks the grant and the file's identity on every call; its character maps and fonts come through `read_app_asset`. The CSP is unchanged, so nothing there may `fetch`, and WebAssembly stays off (`useWasm: false`). `scripts/pdf-assets-plugin.mjs` copies the data files into `dist/pdfjs/`.
- Reading positions of text and PDF files are kept by `positions.rs` under a hash of the path.
- Sample files live in `tests/fixtures/formats/`; edit `scripts/generate-format-fixtures.py` (`--check` verifies them), not the files. In development, `?ui-preview=editor&ui-file=<name>` shows one without Rust.

### AI assistant

- Off by default. `src-tauri/src/ai.rs` is the only code that makes network requests: streaming chat to the address in `ai.json`, over the OpenAI-compatible protocol or Anthropic's messages protocol, with each provider's API key in the macOS Keychain, bound to the address it was entered for. Besides DeepSeek, OpenAI and the old single `custom` slot, the user adds providers of their own (`ai_add_provider`, `ai_remove_provider`; presets in `features/ai/presets.ts`, loaded with the settings pages). The webview's CSP and capabilities stay closed, so never add a frontend `fetch` for it.
- `src/features/ai/prompts.ts` builds messages and cuts or splits long documents; `src/app/aiAssistant.ts` holds the drawer state and receives its IPC from `useDocumentWorkspace.ts`. Answers are rendered through the preview renderer so they are sanitized like any document.
- Tests use a local mock server (Rust) or a fake transport (Vitest). Never put a real key in code, logs, tests or documents.

### Limits and exports

- A file of 200,000 characters or more that opens in reading mode is shown through the preview first (`src/features/document/largeDocument.ts`, `deferredVisual` in the workspace hook): its opening pages, then the whole. It is analyzed and loaded into the editor only when the user starts editing, and until then it is saved as its unchanged source.
- Analysis, preview and export rendering run in `analysis.worker.ts`. A module that touches `document` while loading stops the worker from starting, and everything then falls back to the main thread without an error; `vite.config.ts` aliases one such dependency and checks the worker bundle for it. KaTeX and the code parsers are loaded there only for a document that needs them (`loadMathRenderer`, `loadCodeParsers`).
- The window appears after the entry chunk has run. `vite.config.ts` fails the build when that chunk contains the editor, CodeMirror, PDF.js, Mermaid or KaTeX, or outgrows `ENTRY_BUDGET_BYTES`: import such code lazily, and keep modules the app shell imports free of those dependencies (`findText.ts` and `syntaxRoleNames.ts` exist for that).
- The 2 MiB source-protection threshold is `VISUAL_SIZE_LIMIT_BYTES` in `compatibility.ts`. Raw HTML and footnotes stay visual, and the fragments are rechecked after the editor loads. The 20 MiB document and image limits (200 MiB for a PDF) are enforced in Rust.
- HTML export, print, and preview must keep sanitizing untrusted markup and must not load remote images. Exports read immutable snapshots (`snapshots.rs`, `src/features/export/snapshot.ts`).
- Raw HTML in a document is drawn only when it is in the whitelist read by `core/markdown/htmlFragments.ts` (layout tags, links, tables, `details`, inline marks; a few attributes); anything else shows as source in the editor and is left out of the preview and exports. A tag on a line of its own (`<div align="center">` … `</div>`, `<details>`) is paired by `htmlWrappers.ts` and a tag pair inside a paragraph by `inlineTags.ts`; the editor draws both with decorations (`editor/htmlLayout.ts`) and never changes the source, and never follows a raw HTML link.
- Export PDF and Print render the same page as HTML export and hand it to `src-tauri/src/pdf_export.rs`, which loads it into an offscreen `WKWebView` (JavaScript off) and prints it with `NSPrintOperation`; `window.print()` does nothing in the app's webview. An exported PDF is printed without a page background (`pdfFile` in `css.ts`) and PDFKit then paints the paper color under each whole page, because WebKit never paints the `@page` margins; this keeps text and links. AppKit may call back from its own thread when no panel is shown. Exports (PDF and HTML) write the file chosen in the save panel with `fs::write_chosen_file`, in place and with a timeout, not with `atomic_write`: opening a privacy-protected folder such as Downloads, which the save panel does not grant, blocks.

## Reuse

Search before writing a helper, and extract on the second use instead of copying. `doc/10-代码复用整改.md` holds the full rules, the table of shared code, and the look-alikes that were examined and left apart, each with the reason (read it before merging one of them).

- One fact, one declaration: a limit, an extension list, a regular expression or a message lives in one place. Where TypeScript and Rust must each have a copy, a test compares them.
- When two copies differ only by an error code, a limit, a delay or a class name, make that a parameter. Read both copies before merging: a difference is either a bug (fix it, add a test) or deliberate (keep it, say why in a comment).
- Put a pure function in the layer with the fewest dependencies (`src/core`, or a module without imports) so the worker and the app shell can both use it, then run `npm run build` for the entry and worker checks.
- Rust: hashing and hex are `fs::sha256_hex` and `fs::hex`; bounded reads are in `fs/bounded_file.rs` (`read_open` for a file that is already open); the app's own JSON records go through `record_path`, `load_record` and `save_record` in `fs/app_data.rs`; a directory is opened with `fs::open_canonical_directory` and checked afterwards with `fs::still_at`, and work inside an open directory uses the `…_at` functions of `fs/mod.rs` (`open_file_at`, `create_file_at`, `make_directory_at`, `directory_entries`), never a raw `libc::openat`; size limits are the constants in `file_kinds.rs`; a grant is looked up with `DocumentStore::grant` or `WorkspaceStore::grant`; an image with its bytes is `staging::HeldAsset`, moved in and out of staging with `take_all` and `put_all`.
- TypeScript: colors, `towardContrast` and `isHexColor` are in `reading/color.ts`; HAST types and `textOf` in `core/markdown/hast.ts`; the plain GFM parser in `core/markdown/gfm.ts`; code fences by line in `core/markdown/fences.ts`; front matter in `core/markdown/frontMatter.ts`; image paths in `core/markdown/htmlFragments.ts` (`localAssetPath`) and `editor/assetUrl.ts`; `escapeHtml` in `text/textDocument.ts`; file kinds in `document/kinds.ts`.
- Settings controls (`Row`, `Segmented`, `ToggleRow` in `settingsControls.tsx`, `ColorPalette`), the dialog backdrop (`ModalBackdrop`) and `FocusTrap` come from `src/app/components/`; what both kinds of window do with the settings is in `src/app/settingsEffects.ts`; test stubs shared by two tests go in `tests/helpers/`, and a Rust test takes its folder from `fs::test_dir`.
- In the workspace hook, the wait `while (busyRef.current) await …` stays inline before `takeBusy()`: inside an async helper it lets two callers through.

## Tests

Vitest tests are in `tests/`. Rust tests are inline `#[cfg(test)]` modules, and there is no `src-tauri/tests` directory. Fixtures in `tests/fixtures` are described by `manifest.json`, and the development build loads `tests/fixtures/markdown/F01`–`F05` through `import.meta.glob`; production builds don't include them.

Automated tests don't cover native macOS behavior. Finder integration, Chinese IME input, system PDF output, and performance are verified manually, per `doc/05-验收与发布.md`.

## Project documents

The docs in `doc/` are written in Chinese and start at `doc/README.md`.

- `doc/06-开发进度.md` is the only place task status is recorded. Other documents must not copy it, and `codeComplete`, automated verification, device verification, and user acceptance are tracked separately.
- `doc/02-技术设计.md` includes planned structures and interfaces that may not exist yet, so check the code before relying on it.
- `Markdown编辑器.md` is the original requirements file. Its SHA-256 is recorded in `doc/README.md`, so don't modify it.
- When requirements change, update the product plan, technical design, development plan, Goal list, and acceptance mapping in that order, and record the affected task numbers. Tasks T01–T29 correspond to Goals G01–G29, and later batches keep the same numbering (T81–T89 are the text, source and PDF formats).
