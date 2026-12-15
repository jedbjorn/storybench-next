# Storybench roles

The active Storybench preset sets all worker models and effort.
Keep short decisions and discussion in chat. For independent tasks use the role
returned by `delegation_plan` and pass only the paths, constraints and acceptance
checks needed. Use `wait_for_workers` when available and `agent_status` in
external clients. If delegation is unavailable, work in the current session.
A worker completes only its assignment and returns evidence. No nested workers. The creator approves the
direction, style, final output and any external sharing.

For video, prefer `delegate_iteration` when available. Research distills speech or reads
approved visual samples. Discuss the arc with the creator before design.
Design sets the treatment. Assembly executes the edit. Review checks the
actual output. An exact fix reuses the treatment and targets changed joins.
