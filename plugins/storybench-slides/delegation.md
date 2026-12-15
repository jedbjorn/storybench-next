# Storybench roles

The active Storybench preset sets all worker models and effort.
Keep short decisions and discussion in chat. For independent tasks use the role
returned by `delegation_plan` and pass only the paths, constraints and acceptance
checks needed. Use `wait_for_workers` when available and `agent_status` in
external clients. If delegation is unavailable, work in the current session.
A worker completes only its assignment and returns evidence. No nested workers. The creator approves the
direction, style, final output and any external sharing.

Research extracts relevant evidence and notes. Design specifies the story,
layouts and transitions. Build executes the specification. Review inspects
real exports and reports issues against the approved outline.
