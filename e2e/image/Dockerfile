# The image every Ubuntu E2E job runs in, pinned by tag and digest. No job builds this file:
# `.github/actions/playwright-version` reads the reference off the FROM line, checks that the
# tag names the Playwright the lockfile resolves, and hands it to `container:`. The file exists
# so that Dependabot's docker updates move the tag and the digest together, in the same pull
# request as the npm update of @playwright/test (the `playwright` group in dependabot.yml). It sits
# outside `.github/`: while it was under `.github/`, Dependabot's docker update could not open its
# pull request.
FROM mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe
