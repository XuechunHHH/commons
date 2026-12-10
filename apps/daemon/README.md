# @commons-memory/cli

**The shared memory under every agent your team runs.**

Claude Code, Codex, and Kiro each start from zero. Commons gives them one project memory. Every agent and teammate reads and writes it. It lives on each teammate's machine, and teammates sync it end-to-end encrypted, so the relay sees only ciphertext.

This package is the `commons` command. It connects terminal agents to a project.

## Install

You need Node.js 22.12 or later.

```sh
npm i -g @commons-memory/cli
```

`npm i -g --ignore-scripts @commons-memory/cli` also works. It skips the install script of koffi, which loads the native Relate library and comes with a prebuilt binary.

Or run it without installing:

```sh
npx @commons-memory/cli agents
```

## Use

```sh
commons connect --new "Billing rewrite" --as Ana
commons run claude     # or codex, kiro, gemini; commons agents lists the rest
commons invite         # prints a one-time link for a teammate
```

The teammate runs `commons connect - --as Bo` and pastes the link.

## Commands

- `commons connect` creates this device's keys, then creates a project or joins one by invite link.
- `commons run <agent>` starts an agent already connected to the memory. Claude and Codex get a pinned adapter on the first run.
- `commons agents` lists the agents `commons run` knows, and whether each is installed.
- `commons mcp --project <id>` serves the project's MCP tools over stdio, for any MCP agent.
- `commons invite`, `rotate`, and `remove` manage members. Only admins can run them.
- `commons status`, `share`, and `sync` show and move what waits to sync.
- `commons connect github` and `commons connect notion` import a repo or pages into the memory. They only read.

`commons --help` and `commons <command> --help` list every option.

## Links

- [Website](https://commons-memory.pages.dev)
- [Guide](https://github.com/XuechunHHH/commons/blob/main/docs/guide.md)
- [Source](https://github.com/XuechunHHH/commons)
- [Issues](https://github.com/XuechunHHH/commons/issues)

Commons is beta and hasn't had an external security audit yet. Apache-2.0.
