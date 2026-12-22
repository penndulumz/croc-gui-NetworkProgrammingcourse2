import { cp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const androidRoot = path.join(root, "android");
const javaRoot = path.join(androidRoot, "app", "src", "main", "java");
const resSourceDir = path.join(root, "native", "android", "res");
const resTargetDir = path.join(androidRoot, "app", "src", "main", "res");
const wrapperPropertiesPath = path.join(androidRoot, "gradle", "wrapper", "gradle-wrapper.properties");
const androidManifestPath = path.join(androidRoot, "app", "src", "main", "AndroidManifest.xml");
const wrapperProperties = await readFile(wrapperPropertiesPath, "utf8");
if (!/^distributionUrl=.*$/m.test(wrapperProperties)) {
  throw new Error("Could not find distributionUrl in gradle-wrapper.properties");
}
const compatibleWrapperProperties = wrapperProperties.replace(
  /^distributionUrl=.*$/m,
  "distributionUrl=https\\://services.gradle.org/distributions/gradle-8.14.3-bin.zip",
);
if (compatibleWrapperProperties !== wrapperProperties) {
  await writeFile(wrapperPropertiesPath, compatibleWrapperProperties);
}

async function findMainActivity(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const found = await findMainActivity(target);
      if (found) return found;
    } else if (entry.name === "MainActivity.java") {
      return target;
    }
  }
  return null;
}

const activityPath = await findMainActivity(javaRoot);
if (!activityPath) throw new Error("Capacitor MainActivity.java was not found");

let activity = await readFile(activityPath, "utf8");
const packageName = activity.match(/^package\s+([\w.]+);/m)?.[1];
if (!packageName) throw new Error("Could not read the Android package from MainActivity.java");

const bridgeTemplate = await readFile(path.join(root, "native", "android", "CrocDirectTcpBridge.java"), "utf8");
const bridgeSource = bridgeTemplate.replace(/^package\s+[^;]+;/m, `package ${packageName};`);
await writeFile(path.join(path.dirname(activityPath), "CrocDirectTcpBridge.java"), bridgeSource);

// The LAN Host core is plain JDK (no Android imports) so it can also be
// exercised by the JVM harness in native/android/test; only the bridge glue
// touches WebView. Both files are copied with the generated package name.
for (const fileName of ["CrocLanHostServer.java", "CrocLanHostBridge.java"]) {
  const template = await readFile(path.join(root, "native", "android", fileName), "utf8");
  const source = template.replace(/^package\s+[^;]+;/m, `package ${packageName};`);
  await writeFile(path.join(path.dirname(activityPath), fileName), source);
}

const registerBridge = (className, jsName) =>
  `getBridge().getWebView().addJavascriptInterface(new ${className}(getBridge().getWebView()), "${jsName}");`;

if (!activity.includes("CrocDirectTcpBridge")) {
  const classPattern = /(public\s+class\s+MainActivity\s+extends\s+BridgeActivity\s*\{)/;
  if (!classPattern.test(activity)) throw new Error("Could not locate the generated MainActivity class declaration");
  const registrations = [
    registerBridge("CrocDirectTcpBridge", "CrocDirectTcp"),
    registerBridge("CrocLanHostBridge", "CrocLanHost"),
  ]
    .map((line) => `    ${line}`)
    .join("\n");
  activity = activity.replace(
    classPattern,
    `$1\n  @Override\n  public void onCreate(android.os.Bundle savedInstanceState) {\n    super.onCreate(savedInstanceState);\n${registrations}\n  }`,
  );
  await writeFile(activityPath, activity);
} else if (!activity.includes("CrocLanHostBridge")) {
  // A generated project from an earlier run already installs the TCP bridge;
  // add the LAN Host registration next to it instead of duplicating onCreate.
  const tcpRegistration = /^([ \t]*).*addJavascriptInterface\(new CrocDirectTcpBridge\(.*\);.*$/m;
  if (!tcpRegistration.test(activity)) {
    throw new Error("Could not locate the CrocDirectTcpBridge registration in MainActivity");
  }
  activity = activity.replace(
    tcpRegistration,
    (match, indent) => `${match}\n${indent}${registerBridge("CrocLanHostBridge", "CrocLanHost")}`,
  );
  await writeFile(activityPath, activity);
}

let androidManifest = await readFile(androidManifestPath, "utf8");
if (!androidManifest.includes('android.permission.CAMERA')) {
  androidManifest = androidManifest.replace(
    /(<manifest\b[^>]*>)/,
    '$1\n    <uses-permission android:name="android.permission.CAMERA" />',
  );
}
if (!androidManifest.includes('com.google.mlkit.vision.DEPENDENCIES')) {
  androidManifest = androidManifest.replace(
    /(<application\b[^>]*>)/,
    '$1\n        <meta-data android:name="com.google.mlkit.vision.DEPENDENCIES" android:value="barcode_ui" />',
  );
}
await writeFile(androidManifestPath, androidManifest);

try {
  const resStat = await stat(resSourceDir);
  if (resStat.isDirectory()) {
    await mkdir(resTargetDir, { recursive: true });
    await cp(resSourceDir, resTargetDir, { recursive: true, force: true });
    console.log("Copied CrocFlow Android launcher icons and adaptive resources.");
  }
} catch {
  // Ignore when native/android/res is absent
}

console.log("Installed CrocFlow Android direct TCP transport and LAN Host.");
