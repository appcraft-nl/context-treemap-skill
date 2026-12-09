## Context Usage

**Model:** fixture-model
**Tokens:** 22.9k / 200k (11%)

### Estimated usage by category

| Category | Tokens | Percentage |
|----------|--------|------------|
| System prompt | 3.1k | 1.6% |
| System tools | 12.4k | 6.2% |
| MCP tools | 300 | 0.2% |
| MCP tools (deferred) | 20.6k | 10.3% |
| Custom agents | 450 | 0.2% |
| Memory files | 1.8k | 0.9% |
| Skills | 1.2k | 0.6% |
| Messages | 3.6k | 1.8% |
| Free space | 144k | 72.0% |
| Autocompact buffer | 33.0k | 16.5% |

### MCP Tools

| Tool | Server | Tokens |
|------|--------|--------|
| mcp__acme__search | acme | 1.1k |
| mcp__acme__fetch | acme | 600 |
| mcp__acme__export | acme | 2.4k |
| mcp__claude_ai_Notes__list_notes | claude_ai_Notes | 500 |
| mcp__claude_ai_Notes__create_note | claude_ai_Notes | 900 |
| mcp__widgets__render | widgets | 1.3k |
| mcp__ledger__balance | ledger | 700 |

### Custom Agents

| Agent Type | Source | Tokens |
|------------|--------|--------|
| reviewer | Project | 250 |
| planner | User | 200 |

### Memory Files

| Type | Path | Tokens |
|------|------|--------|
| User | /home/fixture/.claude/CLAUDE.md | 1.2k |
| Project | /work/fixture-project/CLAUDE.md | 600 |

### Skills

| Skill | Source | Tokens |
|-------|--------|--------|
| demo-skill | User | 400 |
| pdf-tools | Plugin | 350 |
| plugin-x:lint | Plugin | 250 |
| idle-skill | Project | 150 |
| other-skill | Project | 50 |
