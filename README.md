# OATutor: Canvas module import and export

Fall 2026 CAHL URAP · Brandon Yea

**Status:** Working proof of concept tested in a separate AWS environment. Full lesson picker integration and production review are still pending. This repository contains a sanitized copy of the test middleware, not the exact code currently deployed in AWS.

## Why this project exists

We want teachers to import ready-made Canvas modules containing OATutor assignments without having to select the correct lesson again for every assignment.

Before this project, the middleware stored a mapping between Canvas's LTI resource ID (`resource_link_id`) and the OATutor lesson ID in DynamoDB. When Canvas copies an assignment, it creates a new resource ID. The old database entry no longer identifies the new assignment.

I found that Canvas preserves the External Tool launch URL when copying or importing an assignment. That gives us a way to carry the lesson ID from the original course to the new course.

## What I built

### 1. Automatic lesson linking

The main change is in the middleware's `/launch` handler. Instead of relying entirely on an existing DynamoDB entry, it can recover the lesson ID from the assignment's URL.

For example, suppose an assignment has the URL `/launch?lesson_id=lesson-a`:

| | Original assignment | Imported assignment |
|---|---|---|
| Canvas LTI resource ID | `resource-123` | `resource-456` |
| Launch URL | `/launch?lesson_id=lesson-a` | `/launch?lesson_id=lesson-a` |
| DynamoDB mapping before launch | `resource-123` → `lesson-a` | None |
| DynamoDB mapping after launch | `resource-123` → `lesson-a` | `resource-456` → `lesson-a` |

The new mapping is created on the first launch, not at import time. The middleware authenticates the LTI request, checks the database, validates the lesson ID against the OATutor catalog, and saves the mapping if one is missing. An existing mapping takes precedence over the URL.

This avoids needing a separate Canvas REST API token to trace copied assignments back to their originals.

### 2. Deep Linking

Automatic linking only works for assignments whose URLs already contain a lesson ID. Deep Linking is how we can put that ID in the URL without having the instructor type it manually.

The intended workflow is:

1. The author of the original module creates a Canvas assignment and chooses OATutor as the External Tool.
2. Canvas sends an LTI 1.1 `ContentItemSelectionRequest` to the middleware.
3. The author selects a lesson in OATutor.
4. OATutor sends a signed response back to Canvas containing the lesson-specific URL.
5. Canvas saves that URL. Later, anyone importing the module gets the same URL and automatic linking handles the new resource ID.

**What is implemented today:** Canvas opens a temporary selection page with one button, “Select OATutor Test Lesson.” The selected lesson is fixed in the original prototype (configurable in this repository via `DEEP_LINK_LESSON_ID`). The signed response successfully populated the Canvas assignment URL in the original tests.

**What is missing:** Connecting this flow to the existing OATutor lesson picker so authors can choose any lesson. Importing instructors should not have to use the picker again. Aaron approved continuing with Deep Linking; the full picker integration has not been implemented.

## What I tested

These tests were performed on the original deployed test Lambda in November and December 2026.

| Test | Result |
|---|---|
| Copy a single assignment to another course | New resource ID linked to the same lesson. |
| Copy a module with three assignments linked to different lessons | All three lesson associations preserved. |
| Export a Canvas `.imscc` package and import into another course | Two new lesson IDs appeared with two distinct resource IDs each, consistent with source and imported launches. |
| Deep Linking with one fixed lesson | Canvas accepted the signed response and saved the lesson-specific URL. |
| Reopen a linked assignment | Existing mapping retrieved. |
| Student is the first person to open an imported assignment | Supported by the launch logic, but not independently verified. |

The test table grew from 10 to 14 entries during the package import experiment, and CloudWatch showed authenticated instructor auto-linking. The full dynamic-picker-to-import workflow has not been tested; the multi-lesson tests used manually prepared URLs.

## Where to find the existing test environment

The following resources were created for this project in AWS region `us-west-1` (N. California). Ask Aaron or Allison for authorized access and confirmation that these resources are still available.

| Resource | Name |
|---|---|
| Lambda (Node.js 24.x) | `oatutor-lti-middleware-brandon-test` |
| API Gateway (REST, POST `/launch`, stage `prod`) | `oatutor-lti-brandon-test-api` |
| DynamoDB table | `resource-lesson-linkage-brandon-test` |
| Lambda IAM role | `oatutor-lti-brandon-test-role` |
| Canvas source course | `OATutor testing 2` |
| Canvas destination course | `OATutor testing` |
| Canvas test tools | `OATutor Brandon Test`, `OATutor Brandon Deep Linking Test` |
| Example test modules | `Brandon Module Copy Test Module`, `Brandon Export Import Test Module` |

The stage name `prod` is just the name of the test API stage. The production middleware and its DynamoDB table were not modified. The original test Lambda still uses shared OATutor frontend/Firebase infrastructure; it is not fully isolated. Do not submit student work or grades through it. Ask the lab before launching it again, and coordinate credential rotation before reusing the environment.

## How to run the code in this repository

If you are joining the project, start here rather than deploying over the existing Lambda:

1. Obtain lab-approved access to AWS, two sandbox Canvas courses, and the `CAHLR/ims-lti` dependency on GitHub.
2. Install Node.js 24 and Git. Run `npm ci`, copy `coursePlans.example.json` to `coursePlans.json`, then run `npm run check`.
3. Follow [the sandbox setup and testing guide](docs/SETUP.md) to configure the DynamoDB table, Lambda, API Gateway, environment variables and Canvas tools, and reproduce the tests.

The example catalog contains two synthetic lessons, so it is enough to verify database mappings without accessing the actual course catalog. For real lessons, obtain an approved `coursePlans.json` from the lab. The default `LINKAGE_ONLY=true` mode returns a JSON response such as `{"linked":true,"privileged":true}` instead of redirecting to the OATutor frontend. It does not initialize Firebase or expose the legacy grading routes.

**Verification limit:** The sanitized version passed JavaScript syntax checks, but dependency installation and a fresh Canvas end-to-end deployment have not been verified. The successful tests above were on the original deployed prototype. Do not deploy this copy directly to production.

## Where to look in the code

Most of the project work is in `index.js`. Search for these identifiers or comments in VS Code:

| File / identifier | What it does |
|---|---|
| `index.js` → `app.post("/launch"` | Receives LTI requests, validates them, and handles both Deep Linking and normal assignment launches. |
| `index.js` → `ContentItemSelectionRequest` | Creates the one-lesson selection page and signs the response to Canvas. Start here for the full picker integration. |
| `index.js` → `if (!linkedLesson && req.query.lesson_id)` | Recovers the lesson ID and saves a missing mapping. |
| `index.js` → `getLinkedLesson`, `setLinkedLesson` | Reads/writes the DynamoDB table. |
| `index.js` → `loadCoursePlansNoEditor`, `findLessonOrMetaLessonById` | Loads the catalog and validates regular lessons and meta-lessons. |
| `index.js` → `/setLesson` | Inherited route for manually linking an assignment. Useful context for understanding the existing picker workflow. |
| `config.js`, `.env.example` | Environment settings and credential placeholders. |
| `canvas-tool.example.xml` | Enables the LTI 1.1 assignment selection placement in Canvas. |
| `coursePlans.example.json` | Synthetic catalog for a safe test. |
| `package.json`, `package-lock.json` | Node.js dependencies and syntax-check command. |

Other files (legacy lesson mapping, semester calculation, backup and PM2 scripts) came from the existing lab middleware. They are retained for context, not new features of this project. The backup and PM2 scripts were not tested for this handoff. Original package attribution is retained.

## What to work on next

### 1. Connect the actual lesson picker to Deep Linking

This is the main remaining feature. Locate the existing lesson selection UI in the OATutor frontend and trace how it calls `/setLesson` for normal assignments. No frontend changes were made in this project.

The new Deep Linking flow needs to return the selected lesson URL to Canvas instead of simply updating a resource-to-lesson mapping. Replace the fixed `config.deepLinkLessonId` selection in the `ContentItemSelectionRequest` branch with a selection from the picker. Keep the signed Canvas request context (consumer, course, return URL and `data`) on the server using expiring, one-time state. When a lesson is chosen, validate the state, role, course and lesson ID, then construct and sign the response on the server. Never expose the consumer secret to the browser.

The exact frontend component and return endpoint still need to be designed. Reuse the existing picker if practical; agree on the interface with the lab before changing it.

**Done when:** An author can select at least two different lessons through the Canvas assignment creation interface and Canvas saves the correct URL for each, without manually entering either URL.

### 2. Verify the complete import workflow

Create a module containing those assignments, export it, import it into a second test course, and open the imported assignments without editing them. Check that DynamoDB stores a new resource ID for each assignment with the correct original lesson ID. Repeat with a student opening a previously unlaunched imported assignment first, using the isolated linkage-only setup.

### 3. Harden the middleware before production

- Distinguish a missing DynamoDB item from a failed read. Use conditional writes and handle concurrent launches so a mapping cannot be accidentally overwritten.
- Test missing, invalid and malformed lesson IDs, existing mappings, failed database writes, unknown consumers, replayed requests, and course/role restrictions.
- Review inherited legacy ID migration, `/auth`, `/setLesson`, `/postScore`, CORS, JWT handling, and dependencies before exposing them. The inherited scoring code can fall back from development to production Firestore collections.
- Verify the sanitized copy's new course allowlist and configuration in Canvas. Use isolated frontend, Firebase and gradebook infrastructure before full student-facing tests.

### 4. Integrate into the lab's production workflow

Review the changes with Aaron and Allison. Agree on how prepackaged modules will be authored and distributed, which middleware repository to merge into, and how the Canvas tool configuration will be updated. The existing production linkage table can be retained after review; the separate AWS resources were for development and testing.

## Handoff and security notes

This copy removes real credentials and the live course catalog, replaces the inherited local `@common/global-config` dependency with `config.js`, redacts sensitive launch logging, adds a course allowlist and unknown-consumer rejection, checks failed auto-link writes, and defaults to linkage-only testing with legacy routes disabled. These are changes made during handoff, not all part of the original tested deployment. See [setup instructions](docs/SETUP.md) for the full configuration.

The original archive contained LTI and Firebase credentials. Removing them from this copy does not invalidate them. Coordinate rotation/revocation with the lab. Keep this repository in a lab-approved private location; do not commit real credentials, logs, or the live catalog.
