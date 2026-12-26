# RunBrowser for GitHub Actions

Runs your [RunBrowser](https://runbrowser.dev) regression tests before a release:
against the site a job just deployed, or the app it just started. The job fails
when a check does not hold. Every check runs even after one
fails: how bad it is is what you decide a rollback on. The full guide is at
[runbrowser.dev/docs/guide-github-actions](https://runbrowser.dev/docs/guide-github-actions).

```yaml
- name: Run browser checks
  uses: runbrowser-dev/run-checks@v0
  with:
    suite-id: 00000000-0000-0000-0000-000000000000
    api-key: ${{ secrets.RUNBROWSER_API_KEY }}   # a secret, never inline
```

Put it after the step that deploys, so it checks what you just shipped.

| Input | Default | |
|---|---|---|
| `suite-id` | | From the suite's header on the dashboard's Checks page |
| `api-key` | | A RunBrowser API key, from a secret. Runs from CI are on Starter and up |
| `api-url` | `https://api.runbrowser.dev` | Only for a self-hosted deployment |
| `fail-on-check-failure` | `true` | `false` reports failures as warnings and lets the job pass |
| `start-tunnel` | `false` | `true` starts a tunnel agent in the job, so the checks open the app it started. On Team and up |
| `tunnel-allow` | | With `start-tunnel`, what the agent may open, like `localhost:3000` |
| `base-url` | | Where the site is this time, like `https://pr-123.example.com`. Empty means each check's own address |
| `tunnel` | | A tunnel for every check of this run, on Team and up; with `start-tunnel`, the name it takes |
| `connect-url` | `https://connect.runbrowser.dev` | Only for a self-hosted deployment |

## Before it is deployed

With `start-tunnel: true` (Team and up) the checks test the app this job
started, before it goes anywhere:

```yaml
- run: npm start &          # the app, on localhost:3000
- name: Run browser checks
  uses: runbrowser-dev/run-checks@v0
  with:
    suite-id: 00000000-0000-0000-0000-000000000000
    api-key: ${{ secrets.RUNBROWSER_API_KEY }}
    start-tunnel: true
    tunnel-allow: localhost:3000
```

The step downloads the tunnel agent, starts it on the runner under a name of
its own, runs the suite with every page opened through it, and stops it. The
browsers still run on RunBrowser; only the connections to the site come out of
the runner. Write the checks against `http://localhost:3000`: that is where the
pages open from. Nothing on the runner is reachable from outside, since the
agent connects out and nothing connects in.

`tunnel-allow` keeps the checks to what they test; without it, a check could
open anything the runner reaches.

Outputs `passed`, `failed`, `total`, `pass-rate` and `needs-review`, for a later
step that wants to post them somewhere.

A failed check shows on the run's summary page as an annotation with the step
that broke and why. The job summary has a table of every check.

On Team and up, a page that changed and that nobody has approved fails the job
as well, and the annotation links to where somebody answers "real bug, or
fine?". The fix is a click, not a commit. On Starter the same annotation is a
warning and the job passes.

The call behind it is synchronous, so the step takes as long as the slowest few
checks in the suite and there is nothing to poll. A suite that checked nothing
fails, because nothing failing is not the same as everything holding.

## Testing

```bash
node --test
```

runs it as GitHub would, against a stand-in for the API.

## License

[MIT](LICENSE).
