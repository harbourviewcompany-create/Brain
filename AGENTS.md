# Brain repository instructions

Start with [the control layer](docs/control/README.md), [the agent workflow](docs/control/agent-build-instructions.md), [Brain 15.0](docs/control/BRAIN_15_ENGINEERING_STANDARD.md), [Brain 16.0](docs/control/BRAIN_16_ENGINEERING_STANDARD.md), and [the master engineering register](docs/control/MASTER_ENGINEERING_REGISTER.md). Read the referenced root controls before acting. These pointers do not replace the controls or narrow Brain's scope.

- Tyler defines Brain. Preserve source, classify authority, and respect GO/HOLD.
- Record exact repository heads, concurrent changes, actual CI job evidence, approved scope, requirements, dependencies and next actionable work before implementation.
- Follow DISCOVER → INVESTIGATE → REPRODUCE → DESIGN → IMPLEMENT → TEST → CHALLENGE → VERIFY → COMMIT → REGISTER → CERTIFY.
- Keep existing failing evidence; no invented validation, no destructive Git operations. Check expected branch head before advancing it.
- Continue authorized isolated work where feasible; distinguish external blockers from actionable defects.
- Production HOLD: no protected-branch merge, deployment, live data mutation, production credential change, paid infrastructure or unauthorized external action without separate approval.
- Report exact commits, tests and limitations. Passing CI is not remote or production certification.

If controls conflict, preserve the conflict and fail closed for the affected action; independent authorized work may continue.
