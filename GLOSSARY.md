# Agent Usage Dashboard

A local, single-user view of everything measurable about how coding agents are used on one machine. It exists to explore session history and find out which statistics are worth watching.

## Language

### Where data comes from

**Source**:
A tool whose records feed the dashboard: Claude Code, Codex, Antigravity CLI (`agy`), T3 Code, or Orca.
_Avoid_: Provider, backend, store

### Units of work

**Session**:
One native Claude Code, Codex, or Antigravity CLI conversation. It is the unit behind every headline session count.
_Avoid_: Conversation, rollout, chat

**Subagent Run**:
An agent conversation started by a Session or another Subagent Run. It counts toward its parent's API-Equivalent Cost and tokens, and never toward the Session count.
_Avoid_: Child session, sidechain, delegate

**Thread**:
An orchestrator's optional grouping above Sessions, carrying orchestration facts such as lineage and pull request state: a T3 Code thread or an Orca chat. One Orca chat can hold several Sessions when it is cleared or resumed.
_Avoid_: Session, workspace

**Turn**:
One prompt and all the agent work that follows until the agent stops.
_Avoid_: Run, exchange

**Tool Call**:
One request by an agent to use a tool, together with its outcome.
_Avoid_: Tool use, function call, invocation

**Tool Category**:
The Source-independent kind of action a Tool Call performs: Shell, File Read, File Edit, Search, Web, MCP, Skill, Delegation, or Other.
_Avoid_: Tool type, tool group

### How work is grouped

**Project**:
A repository, including all of its worktrees and earlier names. Names that differ only in case are one Project. A directory outside any repository is its own Project, unless it sits in a configured project folder such as a tool's scratch folder, which counts as one Project. A project folder can also be set to take in the repositories inside it.
_Avoid_: Workspace, repo, cwd

**Origin**:
What started a Session: the terminal CLI, T3 Code, Orca, or an SDK or automation.
_Avoid_: Entrypoint, client, originator

**Effort**:
The reasoning setting a model request ran with, such as low, medium, high, or xhigh.
_Avoid_: Reasoning level, thinking budget

### Things that go wrong

**Tool Failure**:
A Tool Call that ran and reported an error, including a Non-Zero Exit.
_Avoid_: Tool error

**Non-Zero Exit**:
The subcategory of Tool Failure where a command returned a non-zero status, which is not always a real problem.
_Avoid_: Command error

**Denial**:
A Tool Call that a person, permission rule, or hook stopped from running.
_Avoid_: Rejection, block

**Interruption**:
The user stopping an agent while it was working.
_Avoid_: Abort, cancel

**Provider Error**:
A model provider refusing or failing a request, such as a rate limit, authentication failure, or server error.
_Avoid_: API failure

**Turn Failure**:
A Turn ending in failure, as distinct from any single Tool Call failing.
_Avoid_: Run failure, crash

### Tokens

**Uncached Input**:
Input tokens that were neither read from nor written to a cache.
_Avoid_: Input (unqualified), prompt tokens

### Money

**API-Equivalent Cost**:
What the usage would have cost at pay-per-token API list prices, which is not necessarily what was paid.
_Avoid_: Spend, price, cost (unqualified)

**Estimated Cost**:
An API-Equivalent Cost calculated from token counts and a price table because the Source did not record one.
_Avoid_: Derived cost
