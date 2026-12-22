<!--
Thanks for contributing. A few quick things before you submit:
  - Read CONTRIBUTING.md and docs/DESIGN_DECISIONS.md if you haven't.
  - One logical change per PR.
  - Pre-push E2E validation gate (`npm run test:gate`) must pass locally.
  - Commit messages explain the *why*, not the *what*.
-->

## What this changes

<!-- One paragraph: the problem, applicable DESIGN_DECISIONS.md IDs, and the fix. Reference the issue if there is one. -->

Closes #

## How it was tested

<!-- Concrete: "added unit test X", "ran npm run test:gate against live server + Playwright",
     "verified clean .tgz cold OOBE boot". Not "should work". -->

## Checklist

- [ ] Decision revision, affected IDs, old behavior, reason and acceptance tests recorded.
- [ ] Exact base and candidate reviewed independently. Changed head invalidates approval.
- [ ] Reproduction, command, exit, expected test count and assertions verified.
- [ ] UI scope checked. Matched wide, desktop light/dark and phone captures inspected.
- [ ] Navigation, badges, Activity, splitters after reload, settings effects and errors checked.
- [ ] Dogfood claims backed by native IDs, worker activity, dependency order and terminal state.
- [ ] All required fixes verified and independently reviewed again.
- [ ] Protected actions separately authorized. Rollback and drain verified where applicable.
- [ ] Actual package clean-installed, OOBE exercised and export, archive and metadata scanned.
- [ ] Any inapplicable item has a scope reason confirmed by the reviewer.
- [ ] No secrets, credentials, or internal infrastructure references added.

## Notes for reviewers

<!-- Anything they should look at first, risky areas, alternatives you considered. -->
