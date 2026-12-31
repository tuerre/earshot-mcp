# earshot-mcp

Local MCP server that lets AI assistants (Claude and others) transcribe and analyze audio files they cannot listen to, using your own Gemini API key.

> Status: in development. Not yet published to npm.

## Tools

| Tool | What it does |
|---|---|
| `transcribe_audio` | Transcript with speaker labels and timestamps |
| `analyze_meeting` | Summary, action items, full notes or a custom question |
| `get_result` | Fetches the result of a long-running request |

Formats: `.mp3`, `.m4a`, `.wav`, `.ogg`, `.opus`, `.flac`, `.webm`.

## Requirements

- Node.js 22 or later
- A Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey), set as `GEMINI_API_KEY`

## Privacy

The server runs on your machine, but the audio is processed by Google. The uploaded file is deleted after processing. On the free Gemini tier, Google may use the content to improve its products and human reviewers may read it, so do not send confidential recordings with a free key.
