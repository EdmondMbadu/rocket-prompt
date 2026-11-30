# Weekly email operations

The weekly workflow lives at `/admin/email-management`. The original collection campaigns, HTML template library, recipient filters, and manual sending API remain under **Manual campaigns & templates**.

This implementation starts **paused**. Deploying it does not subscribe accounts or send a campaign. The default audience remains Weekly subscribers only for compatibility. The admin can explicitly choose All eligible users to send to existing and future active, verified accounts with profiles, while preserving marketing opt-outs, weekly unsubscribes, and delivery suppressions. This policy does not create or rewrite user opt-in records.

## Administrator workflow

1. Open **Schedule & audience**. Review the day, time, timezone, sender name, verified sender email, and reply-to email. The default is Friday at 13:00 in `America/Los_Angeles`. Unsaved defaults are not configured settings.
2. Click **Connect sender & delivery events** while paused. This saves the form, verifies the sender with SendGrid, imports the verified sender’s mailing address if empty (it appears in the email footer), creates or reuses the exact RocketPrompt webhook, enables signed delivery events, and saves its public verification key. Other webhooks are preserved. API keys stay in Firebase Secret Manager. The key must allow reading verified senders and reading/writing Event Webhooks; a mail-send-only key can still use **Manual connection / advanced settings**. There, configure the displayed URL with signature verification and processed, delivered, deferred, bounce, dropped, spam report, and unsubscribe events; save its base64 public key and the sender mailing address in RocketPrompt.
3. Open an edition. Choose **Automatic** or **Admin override**, select a prompt or collection, and edit its outcome headline, subject, preheader, introduction, and weekly challenge. Save before sending a test. HTML and plain text previews use the server's delivery renderer. Test emails use `[TEST]`, have no production unsubscribe token, and do not advance an edition.
4. Check the test inbox. Refresh the setup view after the signed provider event arrives. A successful test request and a cryptographically verified event correlated to that RocketPrompt test are both required for activation. SendGrid’s generic “Test Integration” event does not complete this check. The checklist names each outstanding requirement; the activation error also lists only missing steps.
5. In **Audience**, choose **All eligible users** for the existing and future user base, or **Weekly subscribers only** for a separate weekly opt-in. Counts for both are shown before saving. Both exclude unverified/disabled accounts, missing profiles, global marketing opt-outs, weekly unsubscribes, bounces, and complaints. Pause before changing audience mode, then save. Readers can manage their own preference at `/email-preferences`. A missing weekly preference is included only in All eligible users mode; explicit opt-outs always win. Counts describe the current audience; new users may join before a future edition’s audience is frozen.
6. Enable automation when the setup checks pass. This is a standing authorization for scheduled weekly sends; no approval is required each Friday.

The saved schedule and next edition are always visible. Dates include the timezone abbreviation. Schedule changes preserve edition identities and manual overrides. Changing the default feature type changes editable automatic editions only. Pausing or editing sender details does not reset custom per-edition send dates.

**Upcoming weeks** prepares four dated editions. Open any edition to pin a feature just to that week. The same screen supports skipping/restoring and rescheduling a single unsent edition. The per-edition reschedule input uses the administrator's computer timezone and the resulting saved date is displayed in the configured edition timezone.

Content becomes read-only 15 minutes before sending. To change a locked edition, explicitly **Pause & reopen**, then reschedule it at least 15 minutes into the future. Dispatched content cannot be edited. Unsaved changes never become the scheduled email; test sends are disabled while the editor has unsaved changes. Revision checks prevent one admin from overwriting another's work. Unchanged refreshes do not advance revisions.

Email previews and sends include the hosted RocketPrompt logo and the selected feature’s HTTPS image, linked to that feature. Prompt images use `imageUrl`; collections use `heroImageUrl` with their first usable public prompt’s image as fallback. Images retain their proportions and include descriptive alt text. Readers whose email clients block images can still read the prompt and follow its text CTA. Add or change an image on the original prompt/collection, then refresh the admin workspace before testing. Editable editions refresh their content snapshots; locked or dispatched editions keep their frozen content.

## Server workflow

- `weeklyEmailScheduler`: every minute, in UTC. Consults saved settings, prepares content within 24 hours, locks the content and sender snapshot at T−15 minutes, and enqueues dispatch at the saved send time. No browser needs to remain open.
- `deliverWeeklyEmail`: authenticated Cloud Tasks worker. Snapshots the audience into persisted recipient records and processes up to 20 recipients per task. It rechecks pause status, the selected audience policy, marketing opt-outs, Auth eligibility, and public content before submission. Each edition records its audience mode at snapshot creation; later continuation never adds recipients to a frozen audience. Continuations and duplicate invocations use the same recipient ledger.
- `weeklyEmailEvents`: verifies SendGrid ECDSA signatures against the raw request body, correlates recipient and attempt IDs, deduplicates event IDs, updates delivery counts, and suppresses hard bounces/complaints/unsubscribes. It never trusts an unsigned delivery event.
- `snapshotWeeklyEmailEngagement`: daily at 02:00 UTC. Retains up to 31 daily adjusted engagement snapshots per public prompt. Selection uses the collected engagement window, or adjusted lifetime counts until enough daily history exists.
- `recordWeeklyEmailAction`: attributes distinct signed-in reader/prompt/action combinations during the seven days after an edition. Launches, copies, and newly created prompts are tracked separately. Attribution failures never fail the original prompt operation.

Default automation selection requires complete public text prompts, applies a 12-week feature cooldown, and reserves earlier upcoming picks to avoid duplicate scheduled features. Collection picks require at least three usable prompts. Quality (40), engagement (30), freshness (20), and topic variety (10) produce a deterministic heuristic score. Imported initial launch/copy/like counters are removed. Manual editorial choices can override ranking/cooldown but cannot include private, hidden, or organization-only resources.

For collections, only accessible prompts enter the snapshot and count. Public access and collection membership are checked again before dispatch. If a frozen feature becomes private, remaining submissions stop; a replacement is never silently substituted into a partially sent edition.

## Failure and retry behavior

The dispatch window extends for 60 minutes after the scheduled time. No automatic backfill occurs after that window or when enabling automation after a missed scheduled time. Pending and ambiguous recipient records remain visible in delivery history.

- **Accepted**: the provider returned a successful API response, or a verified event establishes processing.
- **Delivered**: a signed provider event says the recipient's mail server accepted the message. This does not prove inbox placement or reading.
- **Failed**: an explicit provider rejection. Only confirmed HTTP 429 rate-limit rejections, with fewer than three attempts and within the dispatch window, are eligible for the admin retry action.
- **Unknown**: a timeout, interrupted submission, or uncertain result. These are never blindly retried. A later signed event can reconcile the record.
- **Excluded**: audience preference, account, content, or send-window eligibility no longer permits submission.

This design does not promise exactly-once provider delivery. There is an unavoidable boundary between provider acceptance and storing the response. Ambiguous results are held to reduce duplicate emails. Pausing stops new submissions; already accepted messages cannot be recalled. Already-frozen recipient lists never gain new subscribers on continuation.

The footer goes to a token-authorized preferences page. Inbox one-click unsubscribe uses an HTTPS POST endpoint. GET requests never change a subscription, preventing link scanners from opting people out. Tokens are random, stored hashed, and remain bound to the original email address. They cannot unsubscribe a later subscription to a different address. Security, verification, and billing messages are unaffected.

## Deployment

The implementation is code-complete and locally verified. Live deployment and activation are separate operations.

Build and test first:

```sh
npm --prefix functions test
npm run build
```

For a scoped backend deployment, select only these new exports with the Firebase CLI's `functions:rocket-prompt:<name>` filters, or deploy the `rocket-prompt` functions codebase after reviewing the complete diff:

```text
getWeeklyEmailWorkspace
saveWeeklyEmailSettings
configureWeeklyEmailProvider
saveWeeklyEmailEdition
previewWeeklyEmail
testWeeklyEmail
getWeeklyEmailRecipients
getWeeklyEmailPreference
setWeeklyEmailPreference
unsubscribeWeeklyEmail
weeklyEmailScheduler
deliverWeeklyEmail
weeklyEmailEvents
snapshotWeeklyEmailEngagement
recordWeeklyEmailAction
```

For an existing weekly-email installation, this image/setup update requires scoped deployments of `getWeeklyEmailWorkspace`, `saveWeeklyEmailSettings`, `configureWeeklyEmailProvider`, `saveWeeklyEmailEdition`, `previewWeeklyEmail`, `testWeeklyEmail`, `weeklyEmailScheduler`, and `deliverWeeklyEmail`, followed by Hosting. No rules or index changes are needed for this update. The guided action is admin-only and never runs on page load. It keeps automation paused and does not send email or subscribe users.

For a first installation, deploy `firestore.rules` with the backend before activation. Deploy Hosting after the production build: the new preferences route and `/api/weekly-email/unsubscribe` function rewrite are required by production email links. Do not deploy only the UI and assume backend scheduling is installed. The UI explains a missing-backend deployment and leaves manual campaigns accessible.

The project needs Cloud Scheduler, Cloud Tasks, and the existing `SENDGRID_API_KEY` secret. Ensure the runtime identities that enqueue jobs (the scheduler, retry callable, and worker) can create tasks in the `deliverWeeklyEmail` queue, and that the queue dispatch identity can invoke that function. Follow Firebase's task queue IAM guidance; do not grant broad public invocation to the worker. Queue permissions should be scoped to the new queue/function where possible.

The weekly Firestore collections and all their subcollections are server-only, including for client admins. Existing profile reads are retained for compatibility; this change is not a complete privacy/security redesign of legacy collections. Profile writes now require ownership/admin access and protect `role`, `admin`, and `userId`, because campaign authorization depends on those fields. Profile schemas retain existing optional fields and existing admin updates.

All queries introduced here use single-field indexes. No new composite index is required.

## Local integration tests

`functions/tests/weekly-email.integration.cjs` refuses to run without both local emulators and the exact `demo-rocket-weekly` project. It clears that demo project's emulator fixtures, never production data. SendGrid and Cloud Tasks are stubbed, so tests cannot submit real email or cloud jobs.

With Firestore and Auth emulators listening at the addresses below:

```sh
FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 \
FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9098 \
GCLOUD_PROJECT=demo-rocket-weekly \
node --test functions/tests/weekly-email.integration.cjs
```

The tests cover both audience modes, activation and delivery to users without a separate weekly opt-in, explicit unsubscribe enforcement in All eligible users mode, protected legacy defaults, admin authorization, server-only data access, role escalation prevention, explicit subscription, opt-outs, activation checks, override isolation, stale edits, preview escaping, test isolation, signed events, duplicate delivery invocations, unsubscribe semantics, attribution deduplication, uncertain submissions, safe retries, pause/private-content stops, and missed windows.

The HTML was reviewed in the browser at desktop and mobile email widths. On November 30, 2026, the image and guided setup update was deployed to RocketPrompt; one real admin test arrived in Gmail with the logo and prompt image visually verified, and the signed test-event handshake completed. Automation remained paused. Outlook and Apple Mail inbox rendering have not been verified.
