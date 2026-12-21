const express = require("express");
const lti = require("ims-lti");
const jwt = require("jsonwebtoken");
const jwtMiddleware = require("express-jwt");
const {
  lessonMapping,
  numericalHashMapping,
} = require("./legacy-lesson-mapping.js");
const { SITE_NAME, config, getConsumerSecret } = require("./config.js");
const { calculateSemester } = require("./calculateSemester.js");
const to = require("await-to-js").default;
const firebaseAdmin = require("firebase-admin");
const serverless = require("serverless-http");
const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, PutCommand, GetCommand} = require("@aws-sdk/lib-dynamodb");


const oatsHost = config.frontendUrl;
const unlinkedPage = "assignment-not-linked";
const alreadyLinkedPage = "assignment-already-linked";
const jwtAlgorithm = "HS256";
const scorePrecision = 3; // how many decimal points to keep

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

// The launch-only test does not need Firebase. Use approved test credentials
// via Application Default Credentials only if legacy score routes are enabled.
function getFirestoreDb() {
  if (!firebaseAdmin.apps.length) {
    firebaseAdmin.initializeApp({ credential: firebaseAdmin.credential.applicationDefault() });
  }
  return firebaseAdmin.firestore();
}

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Do not expose inherited grading/legacy routes in the test handoff by default.
app.use((req, res, next) => {
  if (!config.enableLegacyRoutes && req.path !== "/launch") {
    return res.status(404).send("Not available in launch-only test mode");
  }
  next();
});

// middleware to allow relaxed CORs
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header(
    "Access-Control-Allow-Headers",
    "Origin, X-Requested-With, Content-Type, Accept"
  );
  next();
});

// trust that the reverse proxy has the correct protocol
app.enable("trust proxy");

const LINKAGE_TABLE = config.linkageTable;

const getLinkedLesson = async (resource_link_id) => {
  console.log("getting linked lesson");
  const params = {
    TableName: LINKAGE_TABLE,
    Key: {
      "resource_id": resource_link_id
    },
  }
  try {
    const data = await docClient.send(new GetCommand(params));
    return data.Item?.lesson_id ?? null;
  } catch (error) {
    console.error("getLinkedLesson failed")
    return null;
  }
};

const setLinkedLesson = async (resource_link_id, lesson_num) => {
  console.log("setting linked lesson");
  const params = {
    TableName: LINKAGE_TABLE,
    Item: {
      "resource_id": resource_link_id,
      "lesson_id": lesson_num,
    },
  }
  try {
    const data = await docClient.send(new PutCommand(params));
    return true;
  } catch (error) {
    console.error("setLinkedLesson failed")
    return false;
  }
};

/**
 * Generates a JWT for the requested user (provider)
 * @param provider
 * @param consumer_secret
 * @param consumer_key
 * @param linkedLesson
 * @param privileged
 * @return {*}
 */
const getJWT = (
  provider,
  consumer_secret,
  consumer_key,
  linkedLesson,
  privileged = false
) => {
  return jwt.sign(
    {
      // unique per assignment
      resource_link_id: provider.body.resource_link_id,

      // important for updating score
      lis_outcome_service_url: provider.body.lis_outcome_service_url,
      lis_result_sourcedid: provider.body.lis_result_sourcedid,
      ext_outcome_data_values_accepted:
        provider.body.ext_outcome_data_values_accepted,
      consumer_key,
      signer: provider.body.signer,

      // general fields
      resource_link_title: provider.body.resource_link_title,
      user_id: provider.userId,
      full_name: provider.body.lis_person_name_full,
      course_name: provider.body.context_title,
      course_code: provider.body.context_label,
      course_id: provider.body.context_id,
      linkedLesson,

      // indicates if user is able to edit the linkage
      privileged,

      // LMS platform (e.g. "canvas") — used by the SPA to adjust UI
      tool_consumer_info_product_family_code:
        provider.body.tool_consumer_info_product_family_code || null,
    },
    consumer_secret,
    {
      algorithm: jwtAlgorithm,
      issuer: consumer_key,
      expiresIn: "7 days",
    }
  );
};

/**
 * Checks whether the user is considered privileged (e.g. an instructor).
 * 
 * @param {lti.Provider} provider The provider of the LTI platform.
 * @returns {boolean} Whether the user is considered privileged.
 */
function isPrivileged(provider) {
  // Checks:
  // - Teacher Assistant (TA)
  // - Adminstrator
  // - Instructor
  // - Content Developer (Designer)
  return provider.ta || provider.admin || provider.instructor || provider.content_developer;
}

app.post("/launch", async (req, res) => {
  console.log("launch called");
  const host = oatsHost;

  const consumer_key = req.body.oauth_consumer_key || "";
  const consumer_secret = getConsumerSecret(consumer_key);
  if (!consumer_secret) return res.status(401).send("Unknown LTI consumer");
  const provider = new lti.Provider(consumer_key, consumer_secret);
  console.log("[LTI DEBUG]", {
    protocol: req.protocol,
    host: req.headers.host,
    path: req.path,
    originalPath: req.originalUrl?.split("?")[0],
    knownConsumer: Boolean(consumer_secret),
    lessonInQuery: Boolean(req.query?.lesson_id),
    lessonInBody: Boolean(req.body?.lesson_id)
  });


  // Restore the API Gateway stage prefix for LTI validation
const originalUrl = req.originalUrl;

if (config.stagePrefix && !req.originalUrl.startsWith(config.stagePrefix + "/")) {
  req.originalUrl = config.stagePrefix + req.originalUrl;
}

console.log("[LTI DEBUG] Validation path:", 
  req.originalUrl.split("?")[0]
);

  const isValid = await new Promise((resolve) => {
    provider.valid_request(req, (err, valid) => {
      console.log("[BRANDON TEST] Validation result:", valid);
  
      if (err) {
        console.log(
          "[BRANDON TEST] Validation error:",
          "Validation failed"
        );
      }
  
      resolve(!err && valid);
    });
  });

  req.originalUrl = originalUrl;
  
  if (!isValid) {
    return res.status(401).send("Invalid LTI request");
  }
  
  
  console.log("[BRANDON TEST] LTI request validated");
  console.log("lti provider initialized, populated");
  if (!config.canvasContextIds.includes(String(provider.body.context_id || "")) &&
      !config.canvasCourseIds.includes(String(provider.body.context_id || "")) &&
      !config.canvasCourseIds.includes(String(req.body.custom_canvas_course_id || ""))) {
    return res.status(403).send("Course is not approved for this test");
  }


  const privileged = isPrivileged(provider);
  console.log("privileged: ", privileged);

  // Deep Linking request
if (req.body.lti_message_type === "ContentItemSelectionRequest") {
  if (!privileged) {
    return res.status(403).send("Instructor access required");
  }

  const crypto = require("node:crypto");

  // Configurable single-lesson proof of concept, not a dynamic picker.
  const lessonId = config.deepLinkLessonId;
  if (!findLessonOrMetaLessonById(lessonId, loadCoursePlansNoEditor())) {
    return res.status(400).send("Configured test lesson is not in the catalog");
  }

  const launchUrl = config.publicLaunchUrl + "?lesson_id=" + encodeURIComponent(lessonId);

  // Canvas tells us where to return the selected lesson
  let returnUrl;
  try { returnUrl = new URL(req.body.content_item_return_url); }
  catch { return res.status(400).send("Invalid Canvas return URL"); }

  // Restrict responses to approved test Canvas origin and course IDs.
  const match = returnUrl.pathname.match(/^\/courses\/(\d+)\/external_content\/success\//);
  if (
    returnUrl.origin !== config.canvasOrigin ||
    !match || !config.canvasCourseIds.includes(match[1]) ||
    returnUrl.username ||
    returnUrl.password ||
    returnUrl.hash
  ) {
    return res.status(400).send("Invalid Canvas return URL");
  }

  // Describe the resource Canvas should save
  const contentItems = {
    "@context": "http://purl.imsglobal.org/ctx/lti/v1/ContentItem",
    "@graph": [
      {
        "@type": "LtiLinkItem",
        "@id": launchUrl,
        url: launchUrl,
        title: "OATutor Test Lesson",
        mediaType: "application/vnd.ims.lti.v1.ltilink",
        placementAdvice: {
          presentationDocumentTarget: "frame"
        }
      }
    ]
  };

  // Build the LTI response
  const params = {
    lti_message_type: "ContentItemSelection",
    lti_version: "LTI-1p0",
    content_items: JSON.stringify(contentItems),
    oauth_consumer_key: consumer_key,
    oauth_nonce: crypto.randomBytes(16).toString("hex"),
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_signature_method: "HMAC-SHA1",
    oauth_version: "1.0",
    oauth_callback: "about:blank"
  };

  if (typeof req.body.data === "string") {
    params.data = req.body.data;
  }

  // Sign the response using OAuth 1.0
  const encode = (value) =>
    encodeURIComponent(String(value)).replace(
      /[!'()*]/g,
      c => "%" + c.charCodeAt(0).toString(16).toUpperCase()
    );

  const pairs = [
    ...returnUrl.searchParams.entries(),
    ...Object.entries(params)
  ]
    .filter(([key]) => key !== "oauth_signature")
    .map(([key, value]) => [encode(key), encode(value)]);

  pairs.sort(([a, b], [c, d]) =>
    a < c ? -1 : a > c ? 1 : b < d ? -1 : b > d ? 1 : 0
  );

  const normalized = pairs
    .map(([key, value]) => `${key}=${value}`)
    .join("&");

  const baseString = [
    "POST",
    encode(returnUrl.origin + returnUrl.pathname),
    encode(normalized)
  ].join("&");

  params.oauth_signature = crypto
    .createHmac("sha1", encode(consumer_secret) + "&")
    .update(baseString)
    .digest("base64");

  // Safely generate an HTML form
  const escapeHtml = (value) =>
    String(value)
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/'/g, "&#39;");

  const fields = Object.entries(params)
    .map(([key, value]) =>
      `<input type="hidden" name="${escapeHtml(key)}"
        value="${escapeHtml(value)}">`
    )
    .join("");

  console.log("[DEEP LINKING] Prepared lesson selection:", lessonId);

  return res
    .set("Cache-Control", "no-store")
    .status(200)
    .type("html")
    .send(`
      <h2>Select an OATutor lesson</h2>

      <form method="POST" action="${escapeHtml(returnUrl.href)}">
        ${fields}

        <button type="submit">
          Select OATutor Test Lesson
        </button>
      </form>
    `);
}

  let linkedLesson;
  linkedLesson = await getLinkedLesson(provider.body.resource_link_id);
  linkedLesson = await catchLegacyLessonID(linkedLesson, provider);

  // BRANDON TEST: recover lesson from copied launch URL
if (!linkedLesson && req.query.lesson_id) {
  const lessonId = req.query.lesson_id;

  const coursePlans = loadCoursePlansNoEditor();
  const validLesson = findLessonOrMetaLessonById(
    lessonId,
    coursePlans
  );

  if (validLesson) {
    console.log(
      "[BRANDON TEST] Auto-linking: valid lesson recovered"
    );

    const saved = await setLinkedLesson(
      provider.body.resource_link_id,
      lessonId
    );
    if (!saved) return res.status(503).send("Unable to save lesson mapping");

    // This proof of concept writes a mapping to the configured test table.
    linkedLesson = lessonId;
  } else {
    console.log(
      "[BRANDON TEST] Invalid lesson_id:",
      lessonId
    );
  }
}

  // Safe verification mode: do not redirect to the shared frontend or issue a JWT.
  if (config.linkageOnly) {
    return res.status(200).json({ linked: Boolean(linkedLesson), privileged: Boolean(privileged) });
  }

  const token = getJWT(
    provider,
    consumer_secret,
    consumer_key,
    linkedLesson,
    privileged
  );

  if (provider.student || provider.prospective_student || provider.alumni) {
    // find lesson to send to iff it has been linked by an instructor
    if (!linkedLesson) {
      console.log("student, and not linked");

      res.writeHead(302, {
        Location: `${host}/${unlinkedPage}?token=${token}`,
      });
    } else {
      console.log("student, and linked");

      res.writeHead(302, {
        Location: `${host}/lessons/${linkedLesson}?token=${token}`,
      });
    }
  } else if (privileged) {
    // privileged, let them assign a lesson to the canvas assignment
    if (!linkedLesson) {
      console.log("instructor, and not linked");

      res.writeHead(302, { Location: `${host}?token=${token}` });
    } else {
      console.log("instructor, and linked");

      res.writeHead(302, {
        Location: `${host}/${alreadyLinkedPage}?token=${token}&to=${linkedLesson}`,
      });
    }
  } else {
    // invalid user type
    console.log("invalid user type");
    res.writeHead(302, { Location: `${host}/${unlinkedPage}?token=${token}` });
  }
  res.end();
});

/**
 * Determines the secret to check against based on the issuer field on the jwt token
 * @param req
 * @param payload
 * @param done
 * @return {*}
 */
const multiTenantSecret = (req, payload, done) => {
  const issuer = payload.iss;
  if (!issuer) {
    console.debug("issuer was not present on jwt token");
    return done(new Error("invalid_issuer")); // has the external app been set up properly?
  }
  const secret = getConsumerSecret(issuer);
  if (!secret) {
    console.debug("issuer does not correspond to an assigned issuer");
    return done(new Error("invalid_issuer")); // has the external app been set up properly?
  }
  return done(null, secret);
};

/**
 * Takes an Express req object and finds the auth token in the fields
 * @param req
 * @return {string|null|*}
 */
const getToken = (req) => {
  if (
    req.headers.authorization &&
    req.headers.authorization.split(" ")[0] === "Bearer"
  ) {
    return req.headers.authorization.split(" ")[1];
  } else if (req.query && req.query.token) {
    return req.query.token;
  } else if (req.body && req.body.token) {
    return req.body.token;
  }
  return null;
};

const loadCoursePlansNoEditor = () => {
  const coursePlans = require("./coursePlans.json");
  return coursePlans.filter(({ editor }) => !!!editor);
};

/**
 * Runs a Firestore query against the dev submissions bucket first, and falls back
 * to the prod bucket if the dev bucket comes back empty. This mirrors the
 * REACT_APP_BUILD_TYPE-driven dev/prod split the frontend already writes with
 * (see Firebase.js -> getCollectionName()), which the Lambda's reads never accounted for.
 * @param {(collectionRef: FirebaseFirestore.CollectionReference) => FirebaseFirestore.Query} buildQuery
 * @return {Promise<FirebaseFirestore.QuerySnapshot>}
 */
const queryDevThenProd = async (buildQuery) => {
  const firestoredb = getFirestoreDb();
  const devResult = await buildQuery(
    firestoredb.collection("development_problemSubmissions")
  ).get();
  if (!devResult.empty) {
    return devResult;
  }
  return await buildQuery(firestoredb.collection("problemSubmissions")).get();
};

const findLessonOrMetaLessonById = (id, coursePlansNoEditor) => {
  for (const course of coursePlansNoEditor) {
    const lessons = course.lessons || [];
    const metaLessons = course.metaLessons || [];
    const lesson = lessons.find((entry) => entry.id === id);
    /* the logic is to first search the regular lessons list for a lesson with matching id because a meta lesson might be stored directly inside course.lessons with type: "meta_lesson"
    instead of in course.metaLessons
    Then if we don't find a lesson in regular lessons list, we search the separate metaLessons array for a meta lesson with matching id */
    if (lesson) { 
      return { type: lesson.type === "meta_lesson" ? "meta_lesson" : "lesson", lesson, course };
    }

    const metaLesson = metaLessons.find((entry) => entry.id === id);
    if (metaLesson) {
      return { type: "meta_lesson", lesson: metaLesson, course };
    }
  }
  return null; // returns null if no lesson or meta lesson is found with the given id
};

const getLessonOrMetaLessonLabel = (id, coursePlansNoEditor) => {
  const found = findLessonOrMetaLessonById(id, coursePlansNoEditor);
  if (!found) {
    return null;
  }

  if (found.type === "meta_lesson") {
    return found.lesson.name || found.lesson.id;
  }

  return found.lesson.name.split(" ")[1] + " " + found.lesson.topics;
};

/**
 * Meant for instructors to assign a lesson to a Canvas assignment
 */
app.post(
  "/setLesson",
  jwtMiddleware({
    secret: multiTenantSecret,
    algorithms: [jwtAlgorithm],
    getToken,
  }),
  async (req, res) => {
    console.log("======= setLesson called =======");
    const { user } = req;

    if (!user.privileged) {
      console.log("user not privileged");
      res.status(403).send("user_not_privileged").end();
      console.log("user not privileged");
      return;
    }

    if (!user.resource_link_id) {
      console.log("lost link to resource");
      res.status(400).send("lost_link_to_resource").end();
      return;
    }

    if (!req.body.lesson || !req.body.lesson.id) {
      console.log("no lesson selected");
      res.status(400).send("no_lesson_selected").end();
      return;
    }

    let validPut, linkedLesson;
    linkedLesson = await getLinkedLesson(user.resource_link_id);
    console.log("linkedLesson: ", linkedLesson);

    if (linkedLesson) {
      res
        .status(400)
        .send(
          `resource_already_linked|${JSON.stringify({
            from: user.resource_link_title,
            to: linkedLesson,
          })}`
        )
        .end();
      return;
    }

    validPut = await setLinkedLesson(user.resource_link_id, req.body.lesson.id);

    if (!validPut) {
      res.status(400).send("unknown_error").end();
      return;
    }

    res.status(200).end();
  }
);

/**
 * Handles score updates from learners via platform
 */
app.post(
  "/postScore",
  jwtMiddleware({
    secret: multiTenantSecret,
    algorithms: [jwtAlgorithm],
    getToken,
  }),
  async (req, res) => {
    console.log("======= postScore called =======");
    const { user = {}, body } = req;
    const { consumer_key, linkedLesson, user_id } = user;
    const { components, mastery } = body;

    const consumer_secret = getConsumerSecret(consumer_key);
    if (!consumer_key || !consumer_secret) {
      res.status(400).send("lost_link_to_lms").end();
      return;
    }

    if (!linkedLesson) {
      res.status(400).send("lost_link_to_lms").end();
      return;
    }

    // TODO: define richer grade/reporting semantics for multi-lesson meta lessons.
    const _coursePlansNoEditor = loadCoursePlansNoEditor();
    const linkedLessonEntry = findLessonOrMetaLessonById(
      linkedLesson,
      _coursePlansNoEditor
    );
    const lessonName = getLessonOrMetaLessonLabel(
      linkedLesson,
      _coursePlansNoEditor
    );

    if (linkedLessonEntry?.type === "meta_lesson") {
      console.log(
        "[LTI Meta postScore TEST] meta lesson label:",
        lessonName || linkedLesson
      );
    }

    const provider = new lti.Provider(consumer_key, consumer_secret);
    provider.parse_request(null, user);

    if (!provider.outcome_service) {
      res.status(400).send("unable_to_handle_score").end();
      return;
    }

    const score =
      Math.round(mastery * Math.pow(10, scorePrecision)) /
      Math.pow(10, scorePrecision);

    // If the 'text' extension is not supported, send a regular replaceResult
    if (!provider.outcome_service.supports_result_data('text')) {
      provider.outcome_service.send_replace_result(
        score,
        (err, result) => {
          if (err || !result) {
            console.debug("was unable to send result to your LMS");
            res.status(400).send("unable_to_handle_score").end();
            return;
          }

          res.status(200).end();
        }
      );

      return;
    }

    let semester = calculateSemester(Date.now());
    let lmsUserId = user_id;
    let lesson = lessonName;
    const isMetaLesson = linkedLessonEntry?.type === "meta_lesson";

    let actionDocs = [];
    try {
      if (isMetaLesson) {
        // Meta-lessons span multiple real lessons with their own component keys, so we
        // can't filter by an exact "lesson" field match like standard lessons do (that was
        // the "God Mode" bug -- it returned every submission the student ever made for the
        // semester). Instead, pull the semester's submissions for this user and keep only
        // the ones whose knowledgeComponents overlap with the score breakdown the frontend
        // just sent us. This intentionally does NOT fuzzy-match on the "lesson" string field
        // -- lessons with many fine-grained KCs (e.g. multi-KC lessons) don't reliably share
        // any text with the meta-lesson's display name.
        // Note: deliberately no .orderBy() here. Firestore can serve a query with only
        // equality filters (semester, lms_user_id) using its automatic per-field indexes --
        // no composite index needed. Adding .orderBy() on top of these would require a new
        // composite index (confirmed: this exact shape with .orderBy() hit a
        // FAILED_PRECONDITION "requires an index" error), and the actually-tested 1.7 version
        // never sorted in the query either -- it sorts in JS afterward instead.
        const componentKeys = Object.keys(components || {});
        const metaResult = await queryDevThenProd((ref) =>
          ref
            .where("semester", "==", semester)
            .where("lms_user_id", "==", lmsUserId)
        );
        actionDocs = metaResult.docs.filter((doc) => {
          const kcs = doc.data().knowledgeComponents || [];
          return kcs.some((kc) => componentKeys.includes(kc));
        });
        actionDocs.sort((a, b) => (a.data().time_stamp || 0) - (b.data().time_stamp || 0));
        console.log(
          "[Meta Lesson postScore] componentKeys:",
          componentKeys,
          "| matched docs:",
          actionDocs.length,
          "/",
          metaResult.docs.length
        );
      } else {
        const result = await queryDevThenProd((ref) =>
          ref
            .where("semester", "==", semester)
            .where("lms_user_id", "==", lmsUserId)
            .where("lesson", "==", lesson)
            .orderBy("time_stamp", "asc")
            .orderBy("problemID", "asc")
        );
        actionDocs = result.docs;
      }
    } catch (err) {
      console.error("Error fetching student records");
      actionDocs = [];
    }

    var formattedText = `
        <style>
            .tb { border-collapse: collapse; text-align: center; }
            .tb th, .tb td { padding: 10px; border: solid 1px #777; }
            .correct { background-color: #bde9ba; }
            .wrong { background-color: #f2a6a2; }
        </style>
        <table class="tb">
            <thead><tr>
                <th>Problem ID</th>
                <th>Step ID</th>
                <th>Action Type</th>
                <th>Student Answer</th>
                <th>Time Taken (s)</th>
            </tr></thead>
            <tbody>
    `;

    var lastProblemID = "";
    var lastStepID = "";
    var lastTime = -1;

    try {
      // get time of first action
      if (isMetaLesson) {
        // actionDocs is already the KC-filtered, chronologically-sorted result set for
        // this meta lesson, so its first entry IS the first action -- no separate query
        // needed (and no separate query is possible here: Firestore can't filter by
        // KC-array membership server-side, so there's no way to combine that with
        // .limit(1) the way the standard-lesson branch below does. Filtering by the
        // meta-lesson's own display name, like the standard branch does, would silently
        // match nothing -- submissions are tagged with the real sub-lesson's name, never
        // the meta-lesson's name -- which would leave lastTime stuck at -1 for the first
        // report-table row).
        lastTime = actionDocs.length > 0 ? actionDocs[0].data()["time_stamp"] : -1;
      } else {
        const firstResult = await queryDevThenProd((ref) =>
          ref
            .where("semester", "==", semester)
            .where("lms_user_id", "==", lmsUserId)
            .where("lesson", "==", lesson)
            .orderBy("time_stamp", "asc")
            .orderBy("problemID", "asc")
            .limit(1)
        );
        firstResult.forEach((action) => {
          let data = action.data();
          lastTime = data["time_stamp"];
        });
      }

      // get time of last action before this lesson (across any lesson/meta-lesson)
      const prevResult = await queryDevThenProd((ref) =>
        ref
          .where("lms_user_id", "==", lmsUserId)
          .where("time_stamp", "<", lastTime)
          .orderBy("time_stamp", "desc")
          .limit(1)
      );

      if (prevResult.size == 0) {
        lastTime = -1;
      } else {
        prevResult.forEach((action) => {
          let data = action.data();
          lastTime = data["time_stamp"];
        });
      }
    } catch (err) {
      console.error("Error fetching first/prev action timestamps");
      lastTime = -1;
    }

    actionDocs.forEach((action) => {
      let data = action.data();
      var problemID = "";
      if (data["problemID"] != lastProblemID) {
        problemID = `<a href="https://cahlr.github.io/OATutor-Content-Staging/#/debug/${data["problemID"]}">${data["problemID"]}</a>`;
        lastProblemID = data["problemID"];
      }
      var stepID = "";
      if (data["stepID"] != lastStepID) {
        stepID = data["stepID"];
        lastStepID = data["stepID"];
      }

      let eventType = data["eventType"];

      let input = data["input"]
        ? data["input"]
        : data["hintInput"]
        ? data["hintInput"]
        : "";

      var time =
        lastTime == -1
          ? "N/A"
          : Math.round((data["time_stamp"] - lastTime) / 1000);
      if (time > 300) {
        time = ">300";
      }

      var correct = null;
      if (data["isCorrect"] || data["hintIsCorrect"]) {
        correct = true;
      } else if (data["isCorrect"] == false || data["hintIsCorrect"] == false) {
        correct = false;
      }

      let bgColor = correct ? "correct" : correct !== null ? "wrong" : "na";

      if (eventType === "unlockHint") {
        bgColor = "na";
      }

      lastTime = data["time_stamp"];

      formattedText += `
        <tr>
            <td>${problemID}</td>
            <td>${stepID}</td>
            <td>${eventType}</td>
            <td class="${bgColor}">${input}</td>
            <td>${time}</td>
        </tr>
        `;
    });

    formattedText += `
                </tbody>
            </table>
            `;

    if (actionDocs.length === 0) {
      formattedText = isMetaLesson
        ? "No student activity found for this meta lesson."
        : "No student activity found for this lesson.";
    }

    const text = `
        <h1> Component Breakdown </h1>
        <h4> Overall score: ${Math.round(score * 10000) / 100}%</h4>
        ${Object.keys(components)
          .map(
            (key, i) =>
              `<p>${i + 1}) ${key.replace(/_/g, " ")}: 
        ${"&#9646;".repeat(+components[key] * 10)}
        ${"&#9647;".repeat(10 - +components[key] * 10)}
        </p>`
          )
          .join("")}
        <h4 style="padding-top: 10px"> Problem Stats </h4>
        ${formattedText}
    `;

    provider.outcome_service.send_replace_result_with_text(
      score,
      text,
      (err, result) => {
        if (err || !result) {
          console.debug("was unable to send result with text to your LMS");
          res.status(400).send("unable_to_handle_score").end();
          return;
        }

        res.status(200).end();
      }
    );
  }
);

/**
 * Support legacy Canvas middleware integration (where Canvas assignment names are mapped to lesson numbers)
 */
app.post("/auth", async (req, res) => {
  const { body = {} } = req;
  const {
    lis_person_name_full,
    resource_link_title,
    resource_link_id,
    custom_canvas_assignment_title,
    tool_consumer_info_product_family_code,
    context_label,
    context_title,
    oauth_consumer_key,
  } = body;

  const host = oatsHost;

  // just in case it is not from Canvas
  const assignment_title =
    custom_canvas_assignment_title || resource_link_title || "";

  console.debug("received legacy launch request");

  const lessonNum = lessonMapping[assignment_title];
  let lessonID = null;
  if (
    (Boolean(lessonNum) || lessonNum.toString() === "0") &&
    !isNaN(+lessonNum) &&
    +lessonNum < 150
  ) {
    lessonID = numericalHashMapping[+lessonNum];
  }
  const consumer_key = oauth_consumer_key || "";
  const consumer_secret = getConsumerSecret(consumer_key);
  if (!consumer_secret) return res.status(401).send("Unknown LTI consumer");
  const provider = new lti.Provider(consumer_key, consumer_secret);

  let errFlag = false;

  provider.valid_request(req, (err, is_valid) => {
    if (!is_valid) {
      console.debug("legacy launch from lti consumer was invalid");
      res.send("Invalid request. Please try again or contact your teacher.");
      res.end();
      errFlag = true;
    }
  });

  if (errFlag) return;

  if (lessonNum == null || lessonID == null) {
    console.log("Legacy lesson does not exist");
    res.send(
      `Invalid lesson ID. Please contact your teacher or the ${SITE_NAME} development team to fix this error.`
    );
    res.end();
  } else {
    let err, linkedLesson;
    linkedLesson = await getLinkedLesson(resource_link_id);
    if (!linkedLesson) {
      err = await setLinkedLesson(resource_link_id, lessonID);
      if (err) {
        console.error("Unable to set legacy lesson association");
        // dangerous because grades may not be able to be parsed correctly
      }
    } else {
      linkedLesson = await catchLegacyLessonID(linkedLesson, provider);
    }

    const privileged = isPrivileged(provider);

    const token = getJWT(
      provider,
      consumer_secret,
      consumer_key,
      linkedLesson,
      privileged
    );

    res.writeHead(302, {
      Location: `${host}/lessons/${linkedLesson || lessonID}?token=${token}`,
    });
    res.end();
  }
});

async function catchLegacyLessonID(linkedLesson, provider) {
  if (
    (Boolean(linkedLesson) || linkedLesson === "0" || linkedLesson === 0) &&
    !isNaN(+linkedLesson) &&
    +linkedLesson < 150
  ) {
    // should catch all lessons that were set using numerical lesson IDs instead of the new uuid
    console.debug(
      `updating legacy numerical lesson id: ${linkedLesson} to ${
        numericalHashMapping[+linkedLesson]
      }`
    );
    linkedLesson = numericalHashMapping[+linkedLesson];
    await setLinkedLesson(provider.body.resource_link_id, linkedLesson);
  }
  return linkedLesson;
}

module.exports.handler = serverless(app);