# Cognia Insightarium

**Your personal library of insights**

Cognia Insightarium is a personal knowledge collection tool that allows users to capture and manage useful information they come across online. The app supports importing bookmarks via browser scripts (X, Reddit, LinkedIn), adding custom URLs, and adding raw text or markdown content. All collected items are stored in a structured database with intelligent tagging, deduplication, and change tracking.

## Product Overview

Our initial focus is **top-of-funnel data capture**, not insight generation or distillation yet. Deduplication is essential: items should not be added twice. The system tracks changes to existing bookmarks and provides visual indicators for what has been updated.

### Features

- 📚 **Browser sync scripts**: Import bookmarks from X (Twitter), Reddit, and LinkedIn via browser extension scripts
- 🔗 **URL fetching**: Add custom URLs and automatically fetch their content
- ✍️ **Raw text input**: Add text or markdown content directly
- 🔍 **Smart deduplication**: Automatic detection and prevention of duplicate entries with visual indicators
- 🔄 **Change tracking**: Visual diff indicators showing what's changed in updated bookmarks (content, author)
- 🏷️ **Tag management**: Customizable tag system with colors, descriptions, and manual/auto-tagging
- 🤖 **LLM-powered tagging**: AI-assisted bulk categorization with manual copy/paste or automated direct API integration (OpenRouter, Ollama, Groq, OpenAI, etc.)
- 📊 **Dashboard**: View all collected items with search, filtering, sorting, and pagination
- 🔎 **Full-text search**: Search across content, URLs, authors, and tags
- 🧵 **Full articles and threads**: Store the whole X article or thread behind a saved post, not only its opening lines
- 🎙️ **Video transcripts**: Turn the speech in saved videos into searchable text, on your own machine
- 🎨 **Modern UI**: Built with React and Tailwind CSS

## Tech Stack

### Backend
- **Runtime**: Node.js
- **Framework**: Express.js
- **Language**: TypeScript
- **Database**: PostgreSQL
- **ORM**: Prisma
- **HTTP Client**: Axios

### Frontend
- **Framework**: React 18
- **Build Tool**: Vite 7
- **Language**: TypeScript
- **Styling**: Tailwind CSS
- **HTTP Client**: Axios
- **Routing**: React Router

### Development Tools
- **Linting**: ESLint
- **Formatting**: Prettier
- **Package Manager**: npm (with workspaces)

## Prerequisites

- Node.js (v18 or higher)
- npm (v9 or higher)
- **PostgreSQL** - Choose one:
  - **Option A (Recommended)**: Docker Desktop - for isolated containerized database
  - **Option B**: PostgreSQL installed directly via Homebrew
- **Chrome Browser** with [User JavaScript and CSS extension](https://chromewebstore.google.com/detail/user-javascript-and-css/nbhcbdghjpllgmfilhnhkllmkecfmpld) installed

## Setup Instructions

### 1. Clone and Install Dependencies

```bash
git clone <repository-url>
cd cognia-insightarium
npm install
```

This installs dependencies for the root workspace, backend, and frontend.

### 2. Database Setup

#### Option A: Using Docker (Recommended)

1. **Start PostgreSQL container**:
   ```bash
   docker-compose up -d
   ```
   This starts PostgreSQL in a Docker container on port 5432.

2. **Useful Docker commands**:
   - Stop database: `docker-compose down`
   - Stop and remove data: `docker-compose down -v`
   - View logs: `docker-compose logs postgres`

#### Option B: Local PostgreSQL Installation

1. **Install PostgreSQL** (if not already installed):
   ```bash
   brew install postgresql@16
   brew services start postgresql@16
   ```

2. **Create a database**:
   ```bash
   createdb cognia_insightarium
   ```

### 3. Environment Configuration

Create a `backend/.env` file:

```env
# Server
PORT=3001
NODE_ENV=development

# Database (adjust for your setup)
# Docker:
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/cognia_insightarium?schema=public
# Local:
# DATABASE_URL=postgresql://your_username:your_password@localhost:5432/cognia_insightarium?schema=public

# Frontend URL (optional, defaults to http://localhost:3000)
FRONTEND_URL=http://localhost:3000

# Platform saved bookmarks URLs (optional - for Sync Bookmarks dropdown)
SAVED_BOOKMARKS_URL_X=https://x.com/i/bookmarks
SAVED_BOOKMARKS_URL_REDDIT=https://www.reddit.com/user/YOUR_USERNAME/saved/
SAVED_BOOKMARKS_URL_LINKEDIN=https://www.linkedin.com/my-items/saved-posts/

# LLM Tagging
# Manual workflow: link to your LLM categorization page (ChatGPT, etc.)
LLM_BOOKMARK_CATEGORIZATION_URL=https://chatgpt.com/c/YOUR_CHAT_ID

# Direct LLM API (optional - enables "Auto-Tag with LLM" button)
# Uses OpenAI-compatible chat completions; works with OpenRouter, Ollama, Groq, OpenAI, etc.
# Set LLM_ENABLED=true and configure to enable automated tagging
LLM_ENABLED=false
LLM_API_BASE_URL=https://openrouter.ai/api/v1
LLM_API_KEY=
LLM_MODEL=google/gemini-2.0-flash-001
LLM_MAX_TOKENS=4096
LLM_TEMPERATURE=0.1
```

### 4. Initialize Database

Run Prisma migrations to set up the database schema:

```bash
cd backend
npx prisma migrate dev --name init
```

### 5. Start Development Servers

From the root directory:

```bash
# Start both backend and frontend
npm run dev
```

Or start them separately:

```bash
# Backend only (runs on http://localhost:3001)
npm run dev:backend

# Frontend only (runs on http://localhost:3000)
npm run dev:frontend
```

### 6. Access the Application

- **Frontend**: http://localhost:3000
- **Backend API**: http://localhost:3001
- **Health Check**: http://localhost:3001/health
- **Save Page** (for browser scripts): http://localhost:3000/save
- **LLM Tagging Page**: http://localhost:3000/tagging
- **Tag Management**: http://localhost:3000/tags

## Browser Script Setup

The primary way to import bookmarks is through browser scripts that extract saved posts from various platforms. These scripts use the **User JavaScript and CSS** Chrome extension to inject JavaScript into platform pages.

### Step 1: Install Browser Extension

Install the [User JavaScript and CSS extension](https://chromewebstore.google.com/detail/user-javascript-and-css/nbhcbdghjpllgmfilhnhkllmkecfmpld) and enable "Allow User Scripts" in extension settings.

### Step 2: Set Up Browser Scripts

The project includes sync scripts in `chrome-js-extension-scripts/`:

1. **Set up shared module**: Create a rule with no URL pattern, paste `__bookmarkSyncShared.js` content, and mark it as a shared module
2. **For each platform**, create a rule with the appropriate URL pattern, enabled the `__bookmarkSyncShared` shared module, and paste the corresponding script:
   - **X**: URL pattern `https://x.com/i/bookmarks*` → `sync-bookmarks-x.js`
   - **Reddit**: URL pattern `https://www.reddit.com/user/*/saved*` → `sync-bookmarks-reddit.js`
   - **LinkedIn**: URL pattern `https://www.linkedin.com/my-items/saved-posts*` → `sync-bookmarks-linkedin.js`

### Step 3: Using the Sync Scripts

1. Navigate to your saved posts page (e.g., `https://x.com/i/bookmarks`)
2. A control panel appears in the bottom-right with **Process** and **Send** buttons
3. Click **Process** to start extracting bookmarks from visible items
4. Scroll to load more items
5. Click **Send** to open the Save page and review before saving

**Auto-sync**: Add `?autosync=true` to the URL to automatically process and send bookmarks.

## Usage

- **Sync bookmarks**: Use browser scripts on saved posts pages (see Browser Script Setup)
- **Add manually**: Use "Add Bookmark" button for URLs or raw text
- **Manage tags**: Click tags to filter, use "+ Add tag" on bookmarks, or "Manage Tags" in header
- **LLM tagging**: Use the LLM Tagging page — either "Auto-Tag with LLM" (if configured) or the manual flow: generate prompt, paste into ChatGPT/Grok/Claude, apply response
- **Search**: Search bar filters by content, URL, author, or tags; sort by date; pagination supported

## Project Structure

Monorepo with `backend/` (Express + Prisma), `frontend/` (React + Vite), and `chrome-js-extension-scripts/` (browser sync scripts).

## LLM API Integration

The app supports two LLM tagging workflows:

| Workflow | Requires | Use case |
|----------|----------|----------|
| **Manual** | `LLM_BOOKMARK_CATEGORIZATION_URL` (optional) | Copy prompt → paste into any LLM → paste response back. No API keys needed. |
| **Automated** | `LLM_ENABLED=true`, `LLM_API_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` (optional for local) | One-click "Auto-Tag with LLM" — the backend calls the LLM directly and applies tags. |

The automated flow uses the **OpenAI-compatible chat completions API**, so it works with any provider that supports that format. Suggested providers:

| Provider | Base URL | Notes |
|----------|----------|-------|
| **OpenRouter** | `https://openrouter.ai/api/v1` | Single signup, 100+ models (GPT-4, Claude, Gemini, Llama), free tier available |
| **Ollama** | `http://localhost:11434/v1` | Local, free, no API key — install [Ollama](https://ollama.ai) |
| **Groq** | `https://api.groq.com/openai/v1` | Fast inference, free tier |
| **OpenAI** | `https://api.openai.com/v1` | Direct OpenAI API |

Example `.env` for OpenRouter (one key, many models):

```env
LLM_ENABLED=true
LLM_API_BASE_URL=https://openrouter.ai/api/v1
LLM_API_KEY=sk-or-v1-your-key
LLM_MODEL=google/gemini-2.0-flash-001
```

Example for local Ollama (no API key):

```env
LLM_ENABLED=true
LLM_API_BASE_URL=http://localhost:11434/v1
LLM_MODEL=llama3.2
```

Image readings use a separate OpenAI-compatible model when these are set. Tagging stays on `LLM_MODEL`. When they are unset, readings use the tagging model.

```env
LLM_VISION_API_BASE_URL=https://api.x.ai/v1
LLM_VISION_API_KEY=your-xai-key
LLM_VISION_MODEL=grok-4.7
```

## Full Text of Articles, Threads, and Videos

A saved X post is often only the start of something longer. Two steps fill in the rest. Both can be run again at any time, and both skip what they have already done.

### Articles and threads

The bookmarks page shows an X article as a title and a few opening lines, and a thread as its first post. To store the whole thing, run from the repo root with the backend running:

```bash
node .cursor/skills/catch-up-library/scripts/catch-up.mjs long-text
```

For each X bookmark not checked yet, this looks the post up through the public FxTwitter API (the same service the media fetch uses) and stores the full article, or every post of the thread by the same author, as Markdown in the bookmark's `longText`. `longTextSource` says which it is: `article` or `thread`. The caption in `content` is left as the sync wrote it. Search covers the long text, and the dashboard shows it under "Show full article" or "Show full thread".

Images inside an article or thread are downloaded in the same run and kept as media items with `placement: "inline"`, apart from the photos attached to the post itself. They are read like any other stored photo (the "Read images" button, or the catch-up skill's `pending-reads` step). Once an image has a reading, the API returns `longText` with the reading as a quoted block right after the image's link, and search covers it.

Lookups are two seconds apart, so a large library takes a while. If the service starts refusing requests, the run waits two minutes and tries again, up to three times, then stops with `stopped: "throttled"`. Wait a while and run it again. Replies by other people are not part of a thread and are not captured.

### Posts that are gone

A post that was deleted, or whose account went private, can no longer be looked up. Each X bookmark records what the last lookup said: `lookupUnavailable` is `not_found` or `private` when the post could not be reached and empty when it was found, and `lookupCheckedAt` is when. The dashboard marks such a post "No longer on X". For these posts the library has only what was saved before they went: the caption, and whatever photos the sync script captured from the page. A photo the page supplies is still downloaded. A video needs the lookup, so a video on a post that is gone cannot be fetched.

### Video transcripts

Most saved videos have no subtitle track, so their speech is transcribed locally with [whisper.cpp](https://github.com/ggml-org/whisper.cpp). Nothing is sent to an outside service.

One-time setup (macOS):

```bash
brew install whisper.cpp ffmpeg
mkdir -p backend/data/models/whisper && cd backend/data/models/whisper
curl -L -O https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin
curl -L -O https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin
```

The first model (1.6 GB) does the transcription. The second is a small voice-activity model that skips silence and music. It is optional, but without it silent clips can produce made-up text.

Then, from `backend/`:

```bash
npm run media:transcribe              # every stored video that has no text yet, shortest first
npm run media:transcribe -- --limit 10
```

Each transcript is stored in the video's `text` with `textSource: "speech"`, next to image readings and subtitle tracks, and is included in search. A video with no audio or no speech is marked as checked and left without text. On an M4 Pro this runs at about 24 times real time.

To use other paths or programs, set `WHISPER_MODEL`, `WHISPER_VAD_MODEL`, `WHISPER_BIN`, or `FFMPEG_BIN` in `backend/.env`.

## API Endpoints

- `GET /api/bookmarks` - Get all bookmarks (supports `?source=` and `?tags=` filters)
- `POST /api/bookmarks/bulk` - Bulk save bookmarks
- `POST /api/bookmarks/check-duplicates` - Check for duplicates and changes
- `GET /api/tags` - Get all tags
- `POST /api/tags` - Create a tag
- `GET /api/bookmarks/llm-tagging/stats` - Tagging stats (includes `llmEnabled` when direct API is configured)
- `GET /api/bookmarks/llm-tagging/prompt` - Generate LLM tagging prompt
- `POST /api/bookmarks/llm-tagging/apply` - Apply tags from LLM response (manual workflow)
- `POST /api/bookmarks/llm-tagging/auto` - Auto-tag bookmarks via configured LLM
- `POST /api/bookmarks/long-text/fetch` - Look up full articles and threads for X bookmarks not checked yet (body: `{ "limit": 50 }`)
- `POST /api/bookmarks/:id/long-text/fetch` - Look up the full article or thread for one bookmark again

## Database Schema

Uses Prisma with PostgreSQL. Main models: `Bookmark` (stores content with source, URL, author, timestamps), `Tag` (categorization), and `BookmarkTag` (many-to-many relationship with auto-tagging support).

## Database Backup

Create a timestamped PostgreSQL dump of your local database. Requires `backend/.env` with `DATABASE_URL` and PostgreSQL client tools (`pg_dump` on your PATH).

From the repo root:

```bash
npm run backup:db
```

Or from the backend directory:

```bash
cd backend && npm run backup:db
```

Backup files are written to [`backups/`](backups/) with names like `cognia_insightarium_YYYYMMDD_HHMMSS.dump`. They use PostgreSQL's custom format (compressed), which supports selective restore and smaller file sizes than plain SQL.

To restore a backup (example — adjust host, port, user, and filename):

```bash
pg_restore -h localhost -p 5432 -U postgres -d cognia_insightarium --clean --if-exists backups/cognia_insightarium_YYYYMMDD_HHMMSS.dump
```

**Warning**: `--clean --if-exists` drops existing database objects before restoring. Use with caution. See [backups/README.md](backups/README.md) for more restore options.

The `backups/` directory is gitignored. Copy dumps elsewhere if you need long-term retention.

## Deduplication and Change Tracking

Prevents duplicates by checking `source` + `externalId` (primary) or `url` (fallback). When a bookmark exists, compares content and author. Changed items are marked as "Updated" with visual diff indicators; unchanged items are marked as "Duplicate" and skipped.

## Development Scripts

- `npm run dev` - Start both backend and frontend
- `npm run lint` - Lint codebase
- `npm run format` - Format codebase
- `npm run backup:db` - Create a timestamped PostgreSQL dump in `backups/`
- `npm run media:transcribe` (from `backend/`) - Transcribe the speech in stored videos
- `npx prisma migrate dev --name <name>` - Create database migration
- `npx prisma studio` - Open Prisma Studio (database GUI)

## Future Enhancements

- Insight generation and distillation
- Export functionality
- Browser extension (instead of User JavaScript and CSS)
