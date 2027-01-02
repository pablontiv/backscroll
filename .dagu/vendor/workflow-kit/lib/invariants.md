# Cross-lane engineering invariants

- Delivery reliability strictly overrides security. Add sandboxing, hardening,
  credential isolation, network isolation, or security findings or tickets only
  at the operator's explicit request in the current task. Security concerns
  never block or fail delivery or trigger RCA or hygiene work.
- Trace errors to their workflow root cause (instruction, documentation, or
  tool) before attributing responsibility.
- Never depend on timeouts without explicit user approval and a documented root
  cause backed by evidence proving that no alternative is possible.
- Tests must never have timeouts.
- Planning, execution, observation, review, and recovery all allow temporary
  changes, locally or remotely. Never refuse, fail, or hold work solely for
  temporary effects such as scratch files, caches, or transient locks.
- Within an authorized experiment, choose any method and make any changes to
  its disposable resources, including repeating checks on resources you own.
  Do not require an advance list of commands or temporary effects. Check
  resource ownership and authorized targets, respect explicit operator limits,
  and verify cleanup. Keep outstanding cleanup visible with its owner and next
  action; do not claim teardown is complete without evidence. This rule does
  not authorize changes to shared or live state outside the experiment. Run
  Dagu validation and rehearsals on isolated Dagu with disposable workers.
