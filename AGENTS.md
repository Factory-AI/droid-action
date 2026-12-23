# AGENTS.md

This file provides guidance to Factory Droid Exec when working with code in this repository.

## Development Tools

- Runtime: Bun 1.4.5
- TypeScript with strict configuration

## Common Development Tasks

### Available npm/bun scripts from package.json:

```bash
# Test
bun test

# Formatting
bun run format          # Format code with prettier
bun run format:check    # Check code formatting

# Type checking
bun run typecheck       # Run TypeScript type checker
```

## Architecture Overview

This is a GitHub Action that enables Droid to interact with GitHub PRs and issues. The action operates in two main phases:

### Phase 1: Preparation (`src/entrypoints/prepare.ts`)

1. **Authentication Setup**: Establishes GitHub token via OIDC or GitHub App
2. **Permission Validation**: Verifies actor has write permissions
3. **Trigger Detection**: Evaluates `@droid` mentions or automatic-review flags to determine if Droid should run
4. **Context Creation**: Prepares GitHub context and initial tracking comment

### Phase 2: Execution (`base-action/`)

The `base-action/` directory contains the core Droid Exec invocation logic, which serves a dual purpose:

- **Standalone Action**: Published separately for reuse in other workflows
- **Inner Logic**: Used internally by this GitHub Action after preparation completes

Execution steps:

1. **MCP Server Setup**: Installs and configures GitHub MCP server for tool access
2. **Prompt Generation**: Creates context-rich prompts from GitHub data
3. **Droid Exec Integration**: Executes via Factory's CLI using your `FACTORY_API_KEY`
4. **Result Processing**: Updates comments and creates branches/PRs as needed

### Phase 3: Autoapprove (opt-in, off in GitHub Actions)

Off in GitHub Actions until the judge runs as a separate user: the judge runs pull request code as the job's OS user, next to the credentials that report its verdict. `planRun` in `src/prepare/autoapprove-run.ts` refuses every assessment the plan asks for, prepare freezes no autoapprove script, and the root action's begin step and the steps up to begin in `autoapprove/action.yml` are `if: ${{ false }}`, so no input turns it back on. A workflow that sets `automatic_approve: true`, names `autoapprove` in `run`, or passes `autoapprove_pr_number` on a dispatch gets a warning, and an `@droid autoapprove` comment gets a reply. Keep the steps below wired and tested for when it is turned back on, and keep `github/run-autoapprove.sh` independent of this switch.

When on, the plan comes from `src/github/autoapprove/run-plan.ts`. After the review, the root action asks Factory whether to assess (`autoapprove-begin.ts`), runs the judge Factory serves against the exact head with a minted read-only token (`autoapprove-assess.ts`, `src/core/autoapprove/`), and reports the answer (`autoapprove-settle.ts`). Factory, not the action, decides and publishes any approval. Every autoapprove script runs from a copy frozen and hashed before the review or judge starts; never run them from the action checkout or `PATH`. See `autoapprove/README.md`.

Factory's hosted runs call `github/run-review.sh`, `github/run-autoapprove.sh` and `gitlab/run-review.sh` instead of the composite actions. The GitHub Actions switch-off does not affect hosted autoapprove.

### Key Architectural Components

#### Tag Execution Helpers (`src/tag/`)

- `shouldTriggerTag` detects `@droid` mentions or automatic-review conditions
- `prepareTagExecution` creates tracking comments and dispatches to commands
- `commands/fill.ts` and `commands/review.ts` build prompts and allowed tool lists

#### GitHub Integration (`src/github/`)

- **Context Parsing** (`context.ts`): Unified GitHub event handling
- **Data Fetching** (`data/fetcher.ts`): Retrieves PR/issue data via GraphQL/REST
- **Data Formatting** (`data/formatter.ts`): Converts GitHub data into prompt-ready format for Droid
- **Comment Management** (`operations/comments/`): Creates and updates tracking comments

#### MCP Server Integration (`src/mcp/`)

- **GitHub Actions Server** (`github-actions-server.ts`): Workflow and CI access
- **GitHub Comment Server** (`github-comment-server.ts`): Comment operations
- **GitHub File Operations** (`github-file-ops-server.ts`): File system access
- Auto-installation and configuration in `install-mcp-server.ts`

#### Authentication & Security (`src/github/`)

- **Token Management** (`token.ts`): OIDC token exchange and GitHub App authentication
- **Permission Validation** (`validation/permissions.ts`): Write access verification
- **Actor Validation** (`validation/actor.ts`): Human vs bot detection

### Project Structure

```
src/
├── entrypoints/           # Action entry points
│   ├── prepare.ts         # Main preparation logic
│   ├── update-comment-link.ts  # Post-execution comment updates
│   ├── autoapprove-{begin,assess,settle}.ts  # Opt-in autoapprove steps
│   ├── run-summary.ts     # Local droid-run-output.json summary
│   └── format-turns.ts    # Droid conversation formatting
├── core/                 # Platform-neutral review and autoapprove logic
│   ├── review/           # Review config, prompts, validated-result parsing
│   └── autoapprove/      # Judge, evidence, verdict and plan handling
├── github/               # GitHub integration layer
│   ├── autoapprove/      # Run plan, begin/settle client, PR checks
│   ├── api/              # REST/GraphQL clients
│   ├── data/             # Data fetching and formatting
│   ├── operations/       # Branch, comment, git operations
│   ├── validation/       # Permission and trigger validation
│   └── utils/            # Image downloading, sanitization
├── tag/                  # Tag-based trigger detection and command prep
│   ├── commands/         # Fill/review command helpers
│   └── index.ts          # Orchestrates tag executions
├── mcp/                  # MCP server implementations
├── prepare/              # Preparation orchestration
└── utils/                # Shared utilities
```

## Important Implementation Notes

### Authentication Flow

- Uses GitHub OIDC token exchange for secure authentication
- Supports custom GitHub Apps via `APP_ID` and `APP_PRIVATE_KEY`
- Defaults to the Factory Droid GitHub App when a custom app is not supplied

### MCP Server Architecture

- Each MCP server has specific GitHub API access patterns
- Servers are auto-installed in `~/.factory/droid/mcp/github-{type}-server/`
- Configuration merged with user-provided MCP tool config via `mcp_tools` input

### Tag Execution Design

- `shouldTriggerTag` inspects incoming GitHub events for `@droid` mentions or automatic-review triggers
- `prepareTagExecution` performs permission checks, creates tracking comments, and delegates to the appropriate command
- Fill/review command modules gather GitHub data, generate prompts, and configure MCP tools

### Comment Threading

- Single tracking comment updated throughout execution
- Progress indicated via dynamic checkboxes
- Links to job runs and created branches/PRs
- Sticky comment option for consolidated PR comments

## Code Conventions

- Use Bun-specific TypeScript configuration with `moduleResolution: "bundler"`
- Strict TypeScript with `noUnusedLocals` and `noUnusedParameters` enabled
- Prefer explicit error handling with detailed error messages
- Use discriminated unions for GitHub context types
- Implement retry logic for GitHub API operations via `utils/retry.ts`
