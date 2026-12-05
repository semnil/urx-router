# The image every Ubuntu E2E job runs in, pinned by tag and digest. No job builds this file:
# `.github/actions/playwright-version` reads the reference off the FROM line, checks that the
# tag names the Playwright the lockfile resolves, and hands it to `container:`. The file exists
# so that Dependabot's docker updates move the tag and the digest together, in the same pull
# request as the npm update of @playwright/test (the `playwright` group in dependabot.yml). It sits
# outside `.github/`: Dependabot cannot open a pull request that changes a file there from any
# ecosystem but github-actions.
FROM mcr.microsoft.com/playwright:v1.65.1-noble@sha256:1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579
