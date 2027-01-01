import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

const API_BASE = "https://api.appstoreconnect.apple.com";

function toBase64Url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function createAscJwt({ keyId, issuerId, privateKeyPem }) {
  const now = Math.floor(Date.now() / 1000);
  const header = toBase64Url(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" }));
  const payload = toBase64Url(
    JSON.stringify({
      iss: issuerId,
      iat: now,
      exp: now + 15 * 60,
      aud: "appstoreconnect-v1",
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = NodeCrypto.sign("sha256", Buffer.from(signingInput), {
    key: privateKeyPem,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${toBase64Url(signature)}`;
}

async function ascRequest(method, path, auth, body) {
  const token = createAscJwt(auth);
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { ok: res.ok, status: res.status, data: parsed };
}

function formatErrors(res) {
  if (res.data && typeof res.data === "object" && Array.isArray(res.data.errors)) {
    return res.data.errors.map((e) => `${e.code ?? res.status}: ${e.detail ?? e.title}`).join("; ");
  }
  return `${res.status}: ${typeof res.data === "string" ? res.data.slice(0, 400) : JSON.stringify(res.data)}`;
}

async function ascOrThrow(method, path, auth, body) {
  const res = await ascRequest(method, path, auth, body);
  if (!res.ok) {
    throw new Error(`${method} ${path} failed (${formatErrors(res)})`);
  }
  return res.data;
}

async function waitForBuild(appId, buildNumber, auth) {
  const deadline = Date.now() + 15 * 60_000;
  while (Date.now() < deadline) {
    const query = buildNumber
      ? `/v1/builds?filter[app]=${encodeURIComponent(appId)}&filter[version]=${encodeURIComponent(buildNumber)}&sort=-uploadedDate&limit=5`
      : `/v1/builds?filter[app]=${encodeURIComponent(appId)}&sort=-uploadedDate&limit=5`;
    const res = await ascOrThrow("GET", query, auth);
    const build = res?.data?.[0];
    if (build) {
      const state = build.attributes?.processingState;
      console.log(`Build ${build.attributes?.version} (${build.id}) processingState=${state}`);
      if (state === "VALID") return build;
      if (state === "FAILED" || state === "INVALID") {
        throw new Error(
          `App Store Connect rejected build ${build.attributes?.version} (${state}).`,
        );
      }
    } else {
      console.log(`Waiting for build ${buildNumber || "latest"} to appear in App Store Connect...`);
    }
    await new Promise((r) => setTimeout(r, 15_000));
  }
  throw new Error(`Timed out waiting for build ${buildNumber || "latest"} to finish processing.`);
}

async function main() {
  const bundleId = process.env.ASC_BUNDLE_ID || "dev.rexios.r5code.mobile";
  const keyId = process.env.APPLE_API_KEY_ID?.trim();
  const issuerId = process.env.APPLE_API_ISSUER?.trim();
  const keyPath = process.env.APPLE_API_KEY_PATH?.trim();
  const rawKey = process.env.APPLE_API_KEY?.trim();
  const buildNumber = process.env.BUILD_NUMBER?.trim() || "";
  const releaseTag = process.env.RELEASE_TAG?.trim() || "";
  const feedbackEmail = process.env.FEEDBACK_EMAIL?.trim() || "rexios@rexios.dev";

  if (!keyId || !issuerId || (!keyPath && !rawKey)) {
    throw new Error(
      "Missing APPLE_API_KEY_ID, APPLE_API_ISSUER, or APPLE_API_KEY/APPLE_API_KEY_PATH.",
    );
  }
  const privateKeyPem = keyPath
    ? NodeFS.readFileSync(keyPath, "utf8")
    : rawKey.includes("BEGIN PRIVATE KEY")
      ? rawKey.replace(/\\n/g, "\n")
      : Buffer.from(rawKey, "base64").toString("utf8");

  const auth = { keyId, issuerId, privateKeyPem };

  const apps = await ascOrThrow(
    "GET",
    `/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}`,
    auth,
  );
  const app = apps?.data?.[0];
  if (!app?.id) {
    throw new Error(`No App Store Connect app found for bundleId "${bundleId}".`);
  }
  console.log(`Found App Store Connect app: ${app.attributes?.name} (${app.id})`);

  // Ensure en-US betaAppLocalization has feedbackEmail so external testing can be enabled.
  const appLocs = await ascOrThrow("GET", `/v1/apps/${app.id}/betaAppLocalizations`, auth);
  const enLoc = appLocs?.data?.find((l) => l.attributes?.locale === "en-US");
  if (!enLoc) {
    const createLoc = await ascRequest("POST", "/v1/betaAppLocalizations", auth, {
      data: {
        type: "betaAppLocalizations",
        attributes: {
          locale: "en-US",
          feedbackEmail,
          description: "R5 Code mobile client for remote coding agents.",
        },
        relationships: { app: { data: { type: "apps", id: app.id } } },
      },
    });
    if (!createLoc.ok) {
      console.warn(`Could not create betaAppLocalization: ${formatErrors(createLoc)}`);
    }
  } else if (!enLoc.attributes?.feedbackEmail) {
    const patchLoc = await ascRequest("PATCH", `/v1/betaAppLocalizations/${enLoc.id}`, auth, {
      data: {
        type: "betaAppLocalizations",
        id: enLoc.id,
        attributes: { feedbackEmail },
      },
    });
    if (!patchLoc.ok) {
      console.warn(`Could not update betaAppLocalization: ${formatErrors(patchLoc)}`);
    }
  }

  // Ensure Internal and External beta groups exist.
  const groupsRes = await ascOrThrow("GET", `/v1/apps/${app.id}/betaGroups?limit=200`, auth);
  const groups = groupsRes?.data ?? [];

  let internalGroup = groups.find((g) => g.attributes?.isInternalGroup === true);
  if (!internalGroup) {
    const created = await ascOrThrow("POST", "/v1/betaGroups", auth, {
      data: {
        type: "betaGroups",
        attributes: {
          name: "Internal",
          isInternalGroup: true,
          hasAccessToAllBuilds: true,
        },
        relationships: { app: { data: { type: "apps", id: app.id } } },
      },
    });
    internalGroup = created.data;
    console.log(
      `Created Internal beta group: ${internalGroup.attributes?.name} (${internalGroup.id})`,
    );
  } else {
    console.log(
      `Found Internal beta group: ${internalGroup.attributes?.name} (${internalGroup.id}, hasAccessToAllBuilds=${internalGroup.attributes?.hasAccessToAllBuilds})`,
    );
    if (!internalGroup.attributes?.hasAccessToAllBuilds) {
      const patched = await ascRequest("PATCH", `/v1/betaGroups/${internalGroup.id}`, auth, {
        data: {
          type: "betaGroups",
          id: internalGroup.id,
          attributes: { hasAccessToAllBuilds: true },
        },
      });
      if (patched.ok) {
        internalGroup = patched.data.data;
        console.log("Enabled hasAccessToAllBuilds on Internal group.");
      } else {
        console.warn(
          `Could not enable hasAccessToAllBuilds on Internal group: ${formatErrors(patched)}`,
        );
      }
    }
  }

  let externalGroup = groups.find((g) => g.attributes?.isInternalGroup === false);
  if (!externalGroup) {
    const created = await ascOrThrow("POST", "/v1/betaGroups", auth, {
      data: {
        type: "betaGroups",
        attributes: {
          name: "Public Beta",
          isInternalGroup: false,
          publicLinkEnabled: true,
          feedbackEnabled: true,
        },
        relationships: { app: { data: { type: "apps", id: app.id } } },
      },
    });
    externalGroup = created.data;
    console.log(
      `Created External beta group: ${externalGroup.attributes?.name} (${externalGroup.id})`,
    );
  } else {
    console.log(
      `Found External beta group: ${externalGroup.attributes?.name} (${externalGroup.id}, publicLinkEnabled=${externalGroup.attributes?.publicLinkEnabled})`,
    );
    if (!externalGroup.attributes?.publicLinkEnabled) {
      const patched = await ascRequest("PATCH", `/v1/betaGroups/${externalGroup.id}`, auth, {
        data: {
          type: "betaGroups",
          id: externalGroup.id,
          attributes: { publicLinkEnabled: true, feedbackEnabled: true },
        },
      });
      if (patched.ok) {
        externalGroup = patched.data.data;
        console.log("Enabled publicLinkEnabled on External group.");
      } else {
        console.warn(
          `Could not enable publicLinkEnabled on External group: ${formatErrors(patched)}`,
        );
      }
    }
  }

  const build = await waitForBuild(app.id, buildNumber, auth);
  const resolvedBuildVersion = build.attributes?.version ?? buildNumber;

  // Set What's New text on the build.
  const whatsNew = releaseTag
    ? `R5 Code nightly build (${releaseTag}).`
    : `R5 Code nightly build ${resolvedBuildVersion}.`;
  const buildLocs = await ascRequest("GET", `/v1/builds/${build.id}/betaBuildLocalizations`, auth);
  const existingBuildLoc = buildLocs.data?.data?.find((l) => l.attributes?.locale === "en-US");
  if (!existingBuildLoc) {
    await ascRequest("POST", "/v1/betaBuildLocalizations", auth, {
      data: {
        type: "betaBuildLocalizations",
        attributes: { locale: "en-US", whatsNew },
        relationships: { build: { data: { type: "builds", id: build.id } } },
      },
    });
  } else {
    await ascRequest("PATCH", `/v1/betaBuildLocalizations/${existingBuildLoc.id}`, auth, {
      data: {
        type: "betaBuildLocalizations",
        id: existingBuildLoc.id,
        attributes: { whatsNew },
      },
    });
  }

  // Attach build to Internal group if auto-access isn't enabled on it.
  if (!internalGroup.attributes?.hasAccessToAllBuilds) {
    const addInt = await ascRequest(
      "POST",
      `/v1/betaGroups/${internalGroup.id}/relationships/builds`,
      auth,
      { data: [{ type: "builds", id: build.id }] },
    );
    if (addInt.ok) {
      console.log(`Added build ${resolvedBuildVersion} to Internal group.`);
    } else {
      console.warn(`Could not add build to Internal group: ${formatErrors(addInt)}`);
    }
  }

  // Attach build to External group.
  const addExt = await ascRequest(
    "POST",
    `/v1/betaGroups/${externalGroup.id}/relationships/builds`,
    auth,
    { data: [{ type: "builds", id: build.id }] },
  );
  if (addExt.ok) {
    console.log(
      `Added build ${resolvedBuildVersion} to External group "${externalGroup.attributes?.name}".`,
    );
  } else {
    console.warn(`Could not add build to External group: ${formatErrors(addExt)}`);
  }

  // Submit for Beta App Review if needed (first build of a marketing version).
  let reviewStatus = "already_approved_or_not_required";
  const subCheck = await ascRequest("GET", `/v1/builds/${build.id}/betaAppReviewSubmission`, auth);
  if (subCheck.ok && subCheck.data?.data?.attributes?.betaReviewState) {
    reviewStatus = subCheck.data.data.attributes.betaReviewState;
  } else {
    const submitRes = await ascRequest("POST", "/v1/betaAppReviewSubmissions", auth, {
      data: {
        type: "betaAppReviewSubmissions",
        relationships: { build: { data: { type: "builds", id: build.id } } },
      },
    });
    if (submitRes.ok) {
      reviewStatus = submitRes.data?.data?.attributes?.betaReviewState ?? "SUBMITTED";
      console.log(`Submitted build ${resolvedBuildVersion} for Beta App Review (${reviewStatus}).`);
    } else {
      reviewStatus = `submission_note: ${formatErrors(submitRes)}`;
      console.warn(`Beta App Review submission response: ${formatErrors(submitRes)}`);
    }
  }

  // Re-fetch external group to get the latest publicLink (Apple populates it once enabled / a build is added).
  const refreshedExt = await ascRequest("GET", `/v1/betaGroups/${externalGroup.id}`, auth);
  const publicLink =
    refreshedExt.data?.data?.attributes?.publicLink ??
    externalGroup.attributes?.publicLink ??
    "(pending first external Beta App Review approval)";

  const summary = [
    "### TestFlight distribution",
    `- Build: \`${resolvedBuildVersion}\` (\`${build.id}\`)`,
    `- Internal group: \`${internalGroup.attributes?.name}\` (auto-adds all builds: \`${Boolean(internalGroup.attributes?.hasAccessToAllBuilds)}\`)`,
    `- External group: \`${externalGroup.attributes?.name}\` (public link enabled: \`${Boolean(externalGroup.attributes?.publicLinkEnabled)}\`)`,
    `- Public TestFlight link: ${publicLink}`,
    `- Beta App Review: \`${reviewStatus}\``,
  ].join("\n");
  console.log(`\n${summary}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    NodeFS.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
