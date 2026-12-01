import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { load, JSON_SCHEMA } from 'js-yaml';

const project = 'native/MediFlowAppleApp/project.yml';
const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

function check(version, spec) {
  const app = spec?.targets?.MediFlowMobileApp;
  const settings = app?.settings?.base;
  const plist = app?.info?.properties;
  assert.equal(settings?.MARKETING_VERSION, version,
    `Imposta MARKETING_VERSION a ${version}, la versione di package.json, in ${project} e rigenera con scripts/generate-apple-xcodeproj.sh.`);
  assert.equal(plist?.CFBundleShortVersionString, '$(MARKETING_VERSION)',
    `Imposta CFBundleShortVersionString a $(MARKETING_VERSION) in ${project} e rigenera con scripts/generate-apple-xcodeproj.sh.`);
}

const { version } = JSON.parse(read('package.json'));
const spec = load(read(project), { schema: JSON_SCHEMA });

try {
  check(version, spec);
  if (process.argv.includes('--self-test')) {
    const app = spec.targets.MediFlowMobileApp;
    app.settings.base.MARKETING_VERSION = '0.0.0-synthetic';
    assert.throws(() => check(version, spec), /Imposta MARKETING_VERSION/u);
    app.settings.base.MARKETING_VERSION = version;
    app.info.properties.CFBundleShortVersionString = version;
    assert.throws(() => check(version, spec), /Imposta CFBundleShortVersionString/u);
  }
  console.log(`App per iPhone e iPad allineata a ${version}.`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
