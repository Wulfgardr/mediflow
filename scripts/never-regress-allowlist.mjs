export const NEVER_REGRESS_ALLOWLIST = {
    credentialLiterals: [
        {"path": "lib/reference-data/icd11-who-network-route.test.ts", "pattern": "^\\ \\ \\ \\ const\\ session\\ =\\ \\{\\ id:\\ 'synthetic\\-session',\\ userId:\\ 'synthetic\\-user',\\ username:\\ 'synthetic',\\ role:\\ 'user',\\ authChannel:\\ 'native'\\ \\};$", "reason": "WUL-673: exact canonical WHO URI comparison or inert synthetic fixture line; no network permission or live credential."},
        {"path": "native/MediFlowMac/Tests/MediFlowAppleSharedTests/RepertoriWHOStoreTests.swift", "pattern": "^\\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ case\\ \"pin\":\\ current\\ =\\ connection\\(source,\\ pin:\\ \"synthetic\\-new\\-pin\"\\)$", "reason": "WUL-673: exact canonical WHO URI comparison or inert synthetic fixture line; no network permission or live credential."},
        {
            path: 'lib/ai-providers/fabric/chatgpt-synthetic-synthesis-binding.test.ts',
            pattern: "username:\\s*'synthetic'",
            reason: 'ADR 0134 owner-binding tests use only the synthetic Web session fixture; no live credential or runtime default.',
        },
        {
            path: 'lib/ai-providers/fabric/function-model-preferences.test.ts',
            pattern: "username:\\s*'synthetic'",
            reason: 'Function-preferences HTTP tests use process-local synthetic Web sessions for cancellation and retirement; no live credential is used.',
        },
        {
            path: 'lib/security/portable-supervisor-mini-production.test.ts',
            pattern: "username:\\s*'synthetic-mini-clinician'",
            reason: 'Mini production composition uses only a synthetic Web lifecycle owner in a temporary fixture; no live credential or runtime default.',
        },
        {
            path: 'lib/aifa-catalog-server.test.ts',
            pattern: "username:\\s*'synthetic-aifa'",
            reason: 'AIFA route tests use a synthetic clinician session to verify authentication, cancellation and atomic replacement; no live credential is used.',
        },
        {
            path: 'lib/security/audit.test.ts',
            pattern: "username:\\s*'admin'",
            reason: 'Audit tests use a synthetic native admin actor to verify attribution without relying on live credentials.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/CryptoServiceTests.swift',
            pattern: 'pin:\\s*"1234"',
            reason: 'Crypto compatibility tests use a synthetic PIN fixture to verify PBKDF2 parity with the web implementation.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/CryptoServiceTests.swift',
            pattern: 'pin:\\s*"9999"',
            reason: 'Crypto compatibility tests use a synthetic PIN fixture to verify local master-key wrap and unwrap behavior.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowAppleShared/HomeBasePairedStore.swift',
            pattern: 'username\\s*=\\s*"mediflow\\.homeBase\\.username"',
            reason: 'The paired home-base store persists the operator name under a scoped UserDefaults key; this is an internal setting identifier, not a runtime credential.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/HomeBasePairedStoreTests.swift',
            pattern: 'username:\\s*" doctor "',
            reason: 'Home-base paired-store tests trim a synthetic operator name to verify persistence normalization without using live credentials.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/HomeBasePairedStoreTests.swift',
            pattern: 'username:\\s*"doctor"',
            reason: 'Home-base paired-store tests reuse a synthetic operator fixture to verify round-trip persistence without using live credentials.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/HomeBasePatientsClientTests.swift',
            pattern: 'username:\\s*"doctor"',
            reason: 'Home-base client tests submit a synthetic operator fixture to validate native login payload encoding against a mocked local endpoint.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/PairedPatientsWorkspaceModelLifecycleTests.swift',
            pattern: 'username\\s*=\\s*"doctor"',
            reason: 'PIN-rotation lifecycle tests assign a synthetic operator fixture on the workspace model to drive a mocked login; no live credentials are involved.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/HomeBasePatientsClientTests.swift',
            pattern: 'password:\\s*"1992"',
            reason: 'Home-base client tests use a synthetic password literal only inside a mocked local login exchange and never against a live backend.',
        },
        {
            path: 'lib/api-schemas/api-schemas.test.ts',
            pattern: "username:\\s*'admin'",
            reason: 'API-schema tests use a synthetic admin username fixture to exercise the authSetupSchema validation boundary without real credentials.',
        },
        {
            path: 'lib/api-schemas/api-schemas.test.ts',
            pattern: "password:\\s*'1234'",
            reason: 'API-schema tests use a synthetic password fixture to exercise the authSetupSchema validation boundary without real credentials.',
        },
        {
            path: 'lib/network-identity.test.ts',
            pattern: "username:\\s*'solo-user'",
            reason: 'Network identity tests use a synthetic single-user fixture to validate login-hint derivation without real credentials.',
        },
        {
            path: 'lib/network-identity.test.ts',
            pattern: "username:\\s*'paired-user'",
            reason: 'Network identity tests use a synthetic paired operator fixture to validate session-bound identity state without real credentials.',
        },
        {
            path: 'lib/prescription-delete-concurrency.test.ts',
            pattern: "username:\\s*'prescription-delete-user'",
            reason: 'Prescription delete concurrency tests build a synthetic ServerSession fixture to exercise version-guarded hard deletes without real credentials.',
        },
        {
            path: 'lib/security/settings-write-policy.test.ts',
            pattern: "username:\\s*'policy-user'",
            reason: 'Settings write-policy tests build a synthetic ServerSession fixture to exercise the per-channel write allowlist matrix without real credentials.',
        },
        {
            path: 'lib/ai-providers/fabric/document-synthesis-production-operation.test.ts',
            pattern: "username:\\s*'clinician\\.synthetic'",
            reason: 'Document Synthesis production-operation tests use an explicit synthetic clinician identity with mocked local authority.',
        },
        {
            path: 'lib/ai-providers/fabric/document-synthesis-session-capacity.test.ts',
            pattern: "username:\\s*'clinician\\.synthetic'",
            reason: 'Document Synthesis session-capacity test reuses the synthetic clinician identity of the production-operation tests with mocked local authority.',
        },
        {
            path: 'lib/ai-providers/fabric/patient-insight-authenticated-preview.test.ts',
            pattern: "username:\\s*'synthetic'",
            reason: 'Patient Insight preview tests use a synthetic authenticated session fixture and no live credential.',
        },
        {
            path: 'lib/security/client-application-lock.test.ts',
            pattern: "(?:username|password):\\s*'(?:admin|654321|123456)'",
            reason: 'Client lock tests use fixed local-only credentials to exercise synthetic lock, unlock and password-rejection paths.',
        },
        {
            path: 'lib/security/headless-checkup-active-role-session-grant-production.test.ts',
            pattern: "username:\\s*'synthetic-checkup-production-(?:enrolled|not-enrolled)-user'",
            reason: 'Checkup production grant tests bind two explicit synthetic administrators to isolated local enrollment states.',
        },
        {
            path: 'lib/security/headless-checkup-active-role-session-grant.test.ts',
            pattern: "username:\\s*'synthetic-checkup-admin'",
            reason: 'Checkup grant lifecycle tests reuse one synthetic administrator identity in an isolated in-process owner.',
        },
        {
            path: 'lib/security/pin-change-service.test.ts',
            pattern: 'username:\\s*`synthetic-\\$\\{suffix\\}`',
            reason: 'PIN-change tests derive a unique synthetic username per isolated database fixture.',
        },
        {
            path: 'lib/security/portable-supervisor-context-owner.test.ts',
            pattern: "username:\\s*'synthetic-clinician'",
            reason: 'Portable Supervisor owner tests use an explicit synthetic clinician session against an isolated database fixture.',
        },
        {
            path: 'lib/security/server-auth.test.ts',
            pattern: "username:\\s*'(?:synthetic-auth-operator|username|different-synthetic-user)'",
            reason: 'Server-auth tests use explicit synthetic identities to cover accepted and mismatched sessions.',
        },
        {
            path: 'lib/security/server-session-native-system-owner.test.ts',
            pattern: "username:\\s*'synthetic-(?:user|other)'",
            reason: 'Native system-owner tests distinguish two synthetic local identities without real credentials.',
        },
        {
            path: 'lib/security/server-session-projection-owner-selection-lifecycle.test.ts',
            pattern: "username:\\s*'synthetic-clinician'",
            reason: 'Projection-owner lifecycle tests use an explicit synthetic clinician session.',
        },
        {
            path: 'lib/security/web-auth-lifecycle-owner-adapter.test.ts',
            pattern: 'username:\\s*`synthetic-\\$\\{suffix\\}`',
            reason: 'Web-auth adapter tests derive unique synthetic identities for isolated owner stores.',
        },
        {
            path: 'lib/security/web-auth-lifecycle-owner-process.test.ts',
            pattern: "username\\s*:\\s*'(?:synthetic-|forged|synthetic-late|synthetic-fresh|synthetic-poisoned|synthetic-capability-(?:pending|stale|post-abort)|synthetic-invalid|synthetic-process)'",
            reason: 'Web-auth owner process tests use named synthetic identities to separate race, forgery and lifecycle cases.',
        },
        {
            path: 'lib/security/web-auth-logout-server.test.ts',
            pattern: "username:\\s*'synthetic-logout-operator'",
            reason: 'Logout server tests use a synthetic operator identity against an isolated local session store.',
        },
        {
            path: 'app/api/patients/route.test.ts',
            pattern: "username:\\s*'synthetic-route-user'",
            reason: 'Patient route tests use a synthetic Web owner identity with in-memory SQL and no live credential.',
        },
        {
            path: 'lib/chatgpt-account/account-product-integration.test.ts',
            pattern: "username:\\s*'invented'",
            reason: 'ChatGPT account integration tests use a synthetic owner identity and transport with no live login.',
        },
        {
            path: 'lib/chatgpt-product/product-production.test.ts',
            pattern: "username:\\s*'synthetic'",
            reason: 'ChatGPT product production tests use a synthetic Web owner identity with a local transport fixture.',
        },
        {
            path: 'lib/chatgpt-product/product-preparation.test.ts',
            pattern: "username:\\s*'synthetic'",
            reason: 'Preparation lifecycle tests use only the synthetic Web owner fixture; no live credential or runtime default.',
        },
        {
            path: 'lib/chatgpt-product/product-session.test.ts',
            pattern: "username:\\s*'synthetic'",
            reason: 'ChatGPT product session tests use a synthetic owner identity for isolated lifecycle cases.',
        },
        {
            path: 'lib/patient-create-service.test.ts',
            pattern: "username:\\s*'synthetic-sql-user'",
            reason: 'Patient service tests use a synthetic owner identity with an in-memory SQL fixture.',
        },
        {
            path: 'lib/entry-write-operation.property.test.ts',
            pattern: "^\\s*username:\\s*'synthetic-pbt-clinician',$",
            reason: 'WUL-988: synthetic clinician username fixture in temporary SQLite property test; no live credential.',
        },
    ],
    externalUrls: [
        {
            path: 'native/MediFlowMac/Sources/MediFlowAppleShared/MobileVisitPerson.swift',
            pattern: '^\\s*return URL\\(string: "https://maps\\.apple\\.com/\\?daddr=\\\\\\(destination\\)"\\)$',
            reason: 'WUL-629: directions link for one visit. Nothing leaves the phone until the physician taps Indicazioni and then Apri Mappe in the confirmation; the link is handed to the system Maps app and carries the written address only, never the name, the tax code or clinical data. MediFlow never fetches it.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowAppleShared/MobileVisitSyntheticRuntime.swift',
            pattern: '^\\s*(?:return \\(200, \\[\\["id": "observation-1", "patientId": "visit-synthetic-patient", "codeSystem": "http://loinc\\.org", "code": "29463-7", "display": "Peso",|"unitSystem": "http://unitsofmeasure\\.org", "unitCode": "kg", "value": "62\\.4",)$',
            reason: 'WUL-629: canonical LOINC and UCUM system URIs inside one synthetic observation; identifiers, never fetched.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/MobileVisitTests.swift',
            pattern: '^\\s*XCTAssertEqual\\(person\\.directions\\?\\.absoluteString, "https://maps\\.apple\\.com/\\?daddr=Via%20Inventata%2012%2C%20Test"\\)$',
            reason: 'WUL-629: test oracle proving that the directions link carries the invented address only; never opened.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/MobileVisitTests.swift',
            pattern: '^\\s*(?:\\["id": id, "patientId": "synthetic-patient", "codeSystem": "http://loinc\\.org", "code": display, "display": display,|"unitSystem": "http://unitsofmeasure\\.org", "unitCode": unit, "value": value, "observedAt": "\\\\\\(day\\)T09:00:00\\.000Z", "version": version\\])$',
            reason: 'WUL-629: canonical LOINC and UCUM system URIs inside one synthetic observation; identifiers, never fetched.',
        },
        {
            path: 'lib/terminology.property.test.ts',
            pattern: "^\\s*'http://drive\\.aifa\\.gov\\.it/farmaci\\.csv',$",
            reason: 'WUL-988: synthetic non-HTTPS AIFA URL input to validateAifaManifestInput rejection property; never fetched.',
        },
        {
            path: 'lib/terminology.property.test.ts',
            pattern: "^\\s*'https://example\\.invalid/farmaci\\.csv',$",
            reason: 'WUL-988: reserved invalid-domain URL input to validateAifaManifestInput off-host rejection property; never fetched.',
        },
        {
            path: 'lib/terminology.property.test.ts',
            pattern: "^\\s*'https://user:pass@drive\\.aifa\\.gov\\.it/farmaci\\.csv',$",
            reason: 'WUL-988: synthetic embedded-credentials URL input to validateAifaManifestInput rejection property; never fetched.',
        },
        {
            path: 'lib/terminology.property.test.ts',
            pattern: "^\\s*'https://drive\\.aifa\\.gov\\.it/farmaci/confezioni\\.csv',$",
            reason: 'WUL-988: official HTTPS AIFA catalog URL input to validateAifaManifestInput acceptance property; never fetched.',
        },
        {
            path: 'lib/terminology.property.test.ts',
            pattern: "^\\s*'https://aifa\\.gov\\.it/catalogo\\.csv',$",
            reason: 'WUL-988: official HTTPS AIFA root-domain URL input to validateAifaManifestInput acceptance property; never fetched.',
        },
        {
            path: 'lib/territorial/lombardia/service-packages/diabetes-type2.ts',
            pattern: "^const\\ ALLEGATO_8_URL\\ =\\ 'https://www\\.regione\\.lombardia\\.it/content/dam/rl/canali\\-tematici\\-servizi/01\\-sanita/07\\-ticket\\-ed\\-esenzioni/ticket\\-esenzioni\\-prerstazioni\\-ssr/allegati/allegato\\-8\\-elenco\\-malattie\\-condizioni\\-croniche\\-ed\\-invalidanti\\-30\\-10\\-2026\\.pdf';$",
            reason: 'WUL-921: public source cited by a service package for the physician to open; never fetched by MediFlow.',
        },
        {
            path: 'lib/territorial/lombardia/service-packages/diabetes-type2.ts',
            pattern: "^const\\ NOMENCLATORE_URL\\ =\\ 'https://www\\.regione\\.lombardia\\.it/content/dam/rl/canali\\-tematici\\-servizi/01\\-sanita/07\\-ticket\\-ed\\-esenzioni/ticket\\-esenzioni\\-prerstazioni\\-ssr/allegati/Nomenclatore\\+tariffario\\+dal\\+1\\+ottobre\\+2025\\.xlsx';$",
            reason: 'WUL-921: public source cited by a service package for the physician to open; never fetched by MediFlow.',
        },
        {
            path: 'lib/territorial/lombardia/service-packages/diabetes-type2.ts',
            pattern: "^const\\ SID_AMD_2018_URL\\ =\\ 'https://aemmedi\\.it/wp\\-content/uploads/2009/06/AMD\\-Standard\\-unico1\\.pdf';$",
            reason: 'WUL-921: public source cited by a service package for the physician to open; never fetched by MediFlow.',
        },
        {
            path: 'lib/reference-data/icd11-embedded-parser.ts',
            pattern: "^export const WHO_CATALOG_URL = 'https://icdcdn\\.who\\.int/static/releasefiles/2026-01/SimpleTabulation-ICD-11-MMS-en\\.zip';$",
            reason: 'ADR 0115: fixed public WHO archive, explicit confirmed acquisition only, no redirects, credentials or clinical payload.',
        },
        {
            path: 'lib/aifa-catalog-download.test.ts',
            pattern: 'https://example\\.invalid/catalog(?=["\\x27`])',
            reason: 'Synthetic off-host redirect response for AIFA HEAD rejection tests; no request to the reserved invalid host.',
        },
        {"path": "lib/chatgpt-execution/ordinary-integration.test.ts", "pattern": "^\\ \\ \\ \\ \\ \\ \\ \\ if\\ \\(method\\ ===\\ 'account/login/start'\\)\\ return\\ \\{\\ type:\\ 'chatgptDeviceCode',\\ loginId:\\ 'fixture\\-login',\\ userCode:\\ 'FAKE\\-ONLY',\\ verificationUrl:\\ 'https://auth\\.openai\\.com/fixture\\-never\\-navigate'\\ \\};$", "reason": "WUL-689/691: exact inert device-login response in the synthetic ordinary integration peer; never navigated or fetched."},
        {"path": "lib/reference-data/icd11-who-network-route.test.ts", "pattern": "^const\\ URI\\ =\\ 'http://id\\.who\\.int/icd/release/11/2026\\-01/mms/1000000001';$", "reason": "WUL-673: exact canonical WHO URI comparison or inert synthetic fixture line; no network permission or live credential."},
        {"path": "lib/reference-data/icd11-who-network-route.test.ts", "pattern": "^\\ \\ \\ \\ \\ \\ \\ \\ new\\ Request\\(`https://synthetic\\.invalid/api/v1/network/terminology/who/\\$\\{op\\}\\$\\{suffix\\}`,\\ \\{\\ signal\\ \\}\\);$", "reason": "WUL-673: exact canonical WHO URI comparison or inert synthetic fixture line; no network permission or live credential."},
        {"path": "lib/reference-data/icd11-who-network-route.test.ts", "pattern": "^\\ \\ \\ \\ \\ \\ \\ \\ \\{\\ \\.\\.\\.valid,\\ entries:\\ \\[\\{\\ \\.\\.\\.valid\\.entries\\[0\\],\\ canonicalUri:\\ 'https://example\\.invalid/'\\ \\}\\]\\ \\},$", "reason": "WUL-673: exact canonical WHO URI comparison or inert synthetic fixture line; no network permission or live credential."},
        {"path": "native/MediFlowMac/Sources/MediFlowAppleShared/HomeBaseWHOModels.swift", "pattern": "^\\ \\ \\ \\ private\\ static\\ let\\ mms\\ =\\ \"http://id\\.who\\.int/icd/release/11/2026\\-01/mms/\"$", "reason": "WUL-673: exact canonical WHO URI comparison or inert synthetic fixture line; no network permission or live credential."},
        {"path": "native/MediFlowMac/Tests/MediFlowAppleSharedTests/HomeBaseWHOContractTests.swift", "pattern": "^\\ \\ \\ \\ static\\ let\\ uri\\ =\\ \"http://id\\.who\\.int/icd/release/11/2026\\-01/mms/1000000001\"$", "reason": "WUL-673: exact canonical WHO URI comparison or inert synthetic fixture line; no network permission or live credential."},
        {"path": "native/MediFlowMac/Tests/MediFlowAppleSharedTests/HomeBaseWHOContractTests.swift", "pattern": "^\\ \\ \\ \\ \\ \\ \\ \\ \"http://id\\.who\\.int/icd/release/11/2026\\-01/mms/codeinfo/\"\\ \\+\\ code\\.replacingOccurrences\\(of:\\ \"\\&\",\\ with:\\ \"%26\"\\)\\.replacingOccurrences\\(of:\\ \"/\",\\ with:\\ \"%2F\"\\)$", "reason": "WUL-673: exact canonical WHO URI comparison or inert synthetic fixture line; no network permission or live credential."},
        {"path": "native/MediFlowMac/Tests/MediFlowAppleSharedTests/HomeBaseWHOContractTests.swift", "pattern": "^\\ \\ \\ \\ \\ \\ \\ \\ for\\ \\(key,\\ value\\)\\ in\\ \\[\\(\"code\",\\ \"N/A\"\\),\\ \\(\"code\",\\ \"AA00\\&\\&XA00\"\\),\\ \\(\"canonicalUri\",\\ \"https://example\\.invalid/\"\\),\\ \\(\"canonicalUri\",\\ WHOSyntheticFixtures\\.uri\\.replacingOccurrences\\(of:\\ \"2026\\-01\",\\ with:\\ \"2025\\-01\"\\)\\),\\ \\(\"description\",\\ \"<b>term</b>\"\\),\\ \\(\"description\",\\ \"\\ term\"\\),\\ \\(\"description\",\\ \"term\\\\u\\{200f\\}\"\\),\\ \\(\"system\",\\ \"ICD\\-10\"\\),\\ \\(\"vendor\",\\ \"unexpected\"\\)\\]\\ \\{$", "reason": "WUL-673: exact canonical WHO URI comparison or inert synthetic fixture line; no network permission or live credential."},
        {"path": "native/MediFlowMac/Tests/MediFlowAppleSharedTests/RepertoriWHOStoreTests.swift", "pattern": "^\\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ token:\\ String\\ =\\ \"synthetic\\-token\",\\ server:\\ String\\ =\\ \"https://synthetic\\.invalid\",$", "reason": "WUL-673: exact canonical WHO URI comparison or inert synthetic fixture line; no network permission or live credential."},
        {"path": "native/MediFlowMac/Tests/MediFlowAppleSharedTests/RepertoriWHOStoreTests.swift", "pattern": "^\\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ \\ case\\ \"server\":\\ current\\ =\\ connection\\(source,\\ server:\\ \"https://new\\-synthetic\\.invalid\"\\)$", "reason": "WUL-673: exact canonical WHO URI comparison or inert synthetic fixture line; no network permission or live credential."},
        ...['lib/chatgpt-execution/fixtures/login-peer.ts',
            'lib/chatgpt-execution/fixtures/mac-login-harness.mjs'].map(path => ({
            path,
            pattern: '^(?!.*https?://.*https?://).*https://auth\\.openai\\.com/fixture(?=["\\x27`]).*$',
            reason: 'Synthetic login peers return this exact URL as inert RPC data; they never open or fetch it.',
        })),
        {
            path: 'lib/chatgpt-execution/execution-mac-config.ts',
            pattern: "^\\ \\ \\ \\ \\ \\ \\ \\ chatgpt_base_url:\\ 'https://chatgpt\\.com/backend\\-api/',\\ file_opener:\\ 'vscode',$",
            reason: 'ADR 0134 exact typed readback expectation for the pinned official Codex default; comparison only, no request or egress permission.',
        },
        {
            path: 'lib/chatgpt-account/account-browser.test.ts',
            pattern: 'https://auth\\.openai\\.com/oauth/authorize\\?state=synthetic-test',
            reason: 'Synthetic browser lifecycle payload only; the injected fetcher never sends this URL.',
        },
        {
            path: 'lib/chatgpt-account/account-service.test.ts',
            pattern: 'https://auth\\.openai\\.com/oauth/authorize\\?state=synthetic-test',
            reason: 'Synthetic account transport response only; no real login or network request.',
        },
        {
            path: 'lib/chatgpt-execution/execution-egress-proxy.test.ts',
            pattern: "^\\s*'(?:GET http://auth\\.openai\\.com:443/|CONNECT https://auth\\.openai\\.com:443/) HTTP/1\\.1",
            reason: 'ADR 0134 negative CONNECT tests submit these invalid request targets only to an owned loopback listener and assert no DNS or upstream connection.',
        },
        {
            path: 'lib/chatgpt-execution/execution-transport.test.ts',
            pattern: "if \\(mode === 'diagnostic'\\) return send.*https://auth\\.openai\\.com/private\\?token=PRIVATE_PROVIDER_SENTINEL",
            reason: 'ADR 0134 fake child emits a synthetic error URL to verify diagnostic minimization; no URL is fetched and no token is real.',
        },
        {
            path: 'lib/reference-data/icd11-who-code-check-contract.ts',
            pattern: 'http://id\\.who\\.int/icd/release/11/2026-01/mms/(?=["\\x27`])',
            reason: 'ADR0115: canonical WHO identifier namespace, compared as data only; CodeInfo transport always targets fixed loopback.',
        },
        {
            path: 'lib/reference-data/icd11-who-code-check.test.ts',
            pattern: 'http://id\\.who\\.int/icd/release/11/2026-01/mms/1000000001(?=["\\x27`])',
            reason: 'Synthetic identifier in in-memory CodeInfo and entity response fixtures; no external request.',
        },
        {
            path: 'lib/reference-data/icd11-who-local-node-transport.ts',
            pattern: 'http://id\\.who\\.int(?=["\\x27`])',
            reason: 'ADR0115: remove the already validated identifier prefix to construct a local path; never fetch this URI or its host.',
        },
        {
            path: 'lib/aifa-catalog.ts',
            pattern: 'https://drive\\.aifa\\.gov\\.it/farmaci/confezioni_fornitura\\.csv(?=["\\x27`])',
            reason: 'ADR0125 amendment: fixed public AIFA source for consented HEAD metadata checks and explicit GET updates, without redirects, cookies or clinical data.',
        },
        {
            path: 'lib/aifa-catalog-server.test.ts',
            pattern: 'https://drive\\.aifa\\.gov\\.it/farmaci/confezioni_fornitura\\.csv(?=["\\x27`])',
            reason: 'The AIFA route test verifies exact official-source provenance with a synthetic transport and no external download.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowCoreTests/DiagnosesCodecProvenanceTests.swift',
            pattern: 'http://id\\.who\\.int/icd/release/11/2026-01/mms/1000000001(?=["\\x27`])',
            reason: 'One inert synthetic canonical URI is round-tripped as diagnosis data by the Core codec fixture; no transport or URI dereference occurs.',
        },
        {
            path: 'lib/ai-providers/v2/openai-responses-official-transport.ts',
            pattern: 'https://api\\.openai\\.com/v1/responses',
            reason: 'The provider-v2 transport pins the sole OpenAI Responses egress target; it is server-only, opt-in, policy-gated and cannot be replaced by caller input.',
        },
        {
            path: 'lib/ai-providers/v2/anthropic-messages-official-transport.ts',
            pattern: 'https://api\\.anthropic\\.com/v1/messages',
            reason: 'The provider-v2 transport pins the sole Anthropic Messages egress target; it is server-only, opt-in, workspace-bound and cannot be replaced by caller input.',
        },
        {
            path: 'lib/ai-providers/v2/provider-lifecycle.test.ts',
            pattern: 'https://api\\.openai\\.com(?=["\\x27`])',
            reason: 'The lifecycle test supplies an endpoint-shaped forbidden field to prove that the strict provider binding rejects caller-selected destinations without network access.',
        },
        {
            path: 'lib/reference-data/icd11-who-http-route.test.ts',
            pattern: 'https://mediflow\\.local/api/icd/proxy(?=\\?|["\\x27`])',
            reason: 'The WHO HTTP route test uses one synthetic origin only to construct Request objects for the exact route under test.',
        },
        {
            path: 'lib/aifa-catalog.ts',
            pattern: 'https://www\\.aifa\\.gov\\.it/open-data',
            reason: 'The official AIFA Open Data page is stored as user-reviewed provenance and opened only through an explicit settings link; the catalog importer reads a user-selected local file and performs no network fetch.',
        },
        {
            path: 'lib/compliance-evidence-inventory.ts',
            pattern: '(?:https://eur-lex\\.europa\\.eu/legal-content/EN/TXT/\\?uri=CELEX:(?:02016R0679-20160504|02024R1689-20260727)|https://digital-strategy\\.ec\\.europa\\.eu/en/policies/regulatory-framework-ai)(?=[\'\"]|$)',
            reason: 'The two consolidated EUR-Lex versions and the Commission overview consulted on 2026-09-06 are read-only legal provenance for explicit user review; the inventory performs no fetch or background egress.',
        },
        {
            path: 'lib/retention-policy.ts',
            pattern: '(?:https://www\\.garanteprivacy\\.it/web/guest/home/docweb/-/docweb-display/docweb/9091942|https://siusa-archivi\\.cultura\\.gov\\.it/cgi-bin/siusa/pagina\\.pl\\?Chiave=3&RicProgetto=carte&TipoPag=profdocgen|https://sa-fvg\\.cultura\\.gov\\.it/fileadmin/normativa/d\\.m\\._Sanita_14_feb\\._1997\\.pdf|https://www\\.regione\\.lombardia\\.it/sanita/monitoraggio-dei-servizi-sanitari/gestione-della-documentazione-sanitaria)(?=[\'\"]|$)',
            reason: 'ADR 0176: official sources of the retention profiles, shown as links for the data controller to review; the retention domain performs no fetch or background egress.',
        },
        {
            path: 'lib/compliance-evidence-inventory.test.ts',
            pattern: '(?:https://eur-lex\\.europa\\.eu/legal-content/EN/TXT/\\?uri=CELEX:(?:02016R0679-20160504|02024R1689-20260727)|https://digital-strategy\\.ec\\.europa\\.eu/en/policies/regulatory-framework-ai)(?=[\'\"]|$)',
            reason: 'Compliance inventory tests assert these exact official provenance strings and the bounded URL exceptions without issuing network requests.',
        },
        {
            path: 'lib/aifa-catalog.ts',
            pattern: 'https://www\\.aifa\\.gov\\.it/copyright',
            reason: 'The official AIFA reuse-terms URL is persisted as catalog provenance metadata and is never fetched by the import or search runtime.',
        },
        {
            path: 'lib/siss-urls.ts',
            pattern: 'https://operatorisiss.servizirl.it/',
            reason: 'The canonical SISS URL registry is an explicit, user-driven integration boundary and is documented as such.',
        },
        {
            path: 'lib/siss-session-observer.test.ts',
            pattern: 'https://operatorisiss.servizirl.it/',
            reason: 'SISS session observer tests use canonical operator URLs as synthetic Atlas history fixtures without performing runtime egress.',
        },
        {
            path: 'lib/siss-session-observer.test.ts',
            pattern: 'https://idpcrlmain.crs.lombardia.it/',
            reason: 'SISS session observer tests use documented IdPC checkpoints only as synthetic fixtures for remote-sign detection.',
        },
        {
            path: 'lib/scales/tinetti-poma28-v1.ts',
            pattern: '^\\s*"sourceUrl": "https://www\\.shropscommunityhealth\\.nhs\\.uk/content/doclib/10756\\.pdf",\\s*$',
            reason: 'ADR 0118: exact NHS FPS 006 V1 provenance property, like a FHIR identifier; copied into scale metadata, never fetched. Not a runtime egress permission.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowCore/TinettiPOMA28.swift',
            pattern: '^\\s*sourceUrl: "https://www\\.shropscommunityhealth\\.nhs\\.uk/content/doclib/10756\\.pdf",\\s*$',
            reason: 'ADR 0118: the identical NHS provenance String in the native value object, encoded as metadata without URLSession or automatic fetch; exact file/property/literal only.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowCore/FHIRBundleGenerator.swift',
            pattern: 'http://id\\.who\\.int/icd/release/11/mms',
            reason: 'FHIR coding-system URI identifier inside generated resources, mirroring lib/fhir/clinical-adapter.ts (directory exempted by the scanner); never fetched at runtime.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowCore/FHIRBundleGenerator.swift',
            pattern: 'http://hl7\\.org/fhir/sid/icd-10',
            reason: 'FHIR coding-system URI identifier inside generated resources, mirroring lib/fhir/clinical-adapter.ts; never fetched at runtime.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowCore/FHIRBundleGenerator.swift',
            pattern: 'http://hl7\\.org/fhir/sid/icd-9',
            reason: 'FHIR coding-system URI identifier inside generated resources, mirroring lib/fhir/clinical-adapter.ts; never fetched at runtime.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowCore/FHIRBundleGenerator.swift',
            pattern: 'http://loinc\\.org',
            reason: 'FHIR coding-system URI inside generated resources, mirroring lib/fhir/clinical-adapter.ts; never fetched at runtime.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowCore/FHIRBundleGenerator.swift',
            pattern: 'http://terminology\\.hl7\\.org/CodeSystem/condition-clinical',
            reason: 'FHIR coding-system URI inside generated resources, mirroring lib/fhir/clinical-adapter.ts; never fetched at runtime.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowCore/FHIRBundleGenerator.swift',
            pattern: 'http://terminology\\.hl7\\.org/CodeSystem/v3-ActCode',
            reason: 'FHIR coding-system URI inside generated resources, mirroring lib/fhir/clinical-adapter.ts; never fetched at runtime.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowCore/FHIRBundleGenerator.swift',
            pattern: 'http://unitsofmeasure\\.org',
            reason: 'UCUM system URI inside generated observation resources, mirroring lib/fhir/clinical-adapter.ts; never fetched at runtime.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowAppleShared/AppleFoundation/SystemActions.swift',
            pattern: 'https://operatorisiss.servizirl.it/',
            reason: 'The native PRREG handoff opens the regional portal dashboard in the system browser on explicit user action, mirroring lib/siss-urls.ts; no background egress.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/PairedPatientsWorkspaceModelPrregTests.swift',
            pattern: 'https://operatorisiss.servizirl.it/',
            reason: 'PRREG handoff tests assert the portal dashboard URL against a spy; no runtime egress.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/PairedPatientsWorkspaceSelectionTests.swift',
            pattern: 'https://\\\\\\(host\\)',
            reason: 'Selection tests use UUID-scoped reserved .invalid hosts; a private ephemeral URLProtocol intercepts every request and rejects unregistered hosts, with no network fallback.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowAppleShared/HomeBaseBonjourDiscovery.swift',
            pattern: 'https://\\\\\\(hostName\\):\\\\\\(port\\)',
            reason: 'Bonjour discovery assembles a paired local server URL from the discovered host and port at runtime; it is not a hardcoded external endpoint.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/HomeBaseBonjourDiscoveryTests.swift',
            pattern: 'https://mediflow-smoke\\.local:3443',
            reason: 'Bonjour discovery tests use a synthetic .local host to validate candidate normalization without performing network egress.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/HomeBasePairedStoreTests.swift',
            pattern: 'https://home-base\\.test',
            reason: 'Home-base paired-store tests use a synthetic .test server URL to verify trimmed persistence without contacting a live endpoint.',
        },
        {
            path: 'lib/security/request-transport.test.ts',
            pattern: "(?:new Request\\('http://mediflow-home\\.local:3000/api/(?:auth/login|system/probe)'|origin: 'https://mediflow-home\\.local:3000')",
            reason: 'Request-transport tests use one explicit synthetic LAN .local origin to verify secure cookies and exact same-origin reconstruction through the TLS proxy; they construct Request values without network egress.',
        },
        {
            path: 'native/MediFlowMac/Package.swift',
            pattern: 'https://github\\.com/apple/swift-crypto\\.git',
            reason: 'SwiftPM resolves the pinned swift-crypto package during explicit build setup; this is dependency resolution, not runtime patient-data egress.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/UnreadableFieldEditMatrixTests.swift',
            pattern: 'http://loinc\\.org',
            reason: 'LOINC appears as a terminology system identifier in the synthetic observation of the unreadable-field edit matrix and does not initiate network access.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/UnreadableFieldEditMatrixTests.swift',
            pattern: 'http://unitsofmeasure\\.org',
            reason: 'UCUM appears as a terminology system identifier in the synthetic observation of the unreadable-field edit matrix and does not initiate network access.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowAppleShared/AppleFoundation/PairedPatientsWorkspaceModel.swift',
            pattern: 'http://loinc\\.org',
            reason: 'LOINC appears as a terminology system identifier in UI test seed data and does not initiate network access.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowAppleShared/AppleFoundation/PairedPatientsWorkspaceModel.swift',
            pattern: 'http://unitsofmeasure\\.org',
            reason: 'UCUM appears as a terminology system identifier in UI test seed data and does not initiate network access.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowAppleShared/AppleFoundation/PairedPatientClinicalSections.swift',
            pattern: 'https?://loinc\\.org(?=[",\\s])',
            reason: 'LOINC is rendered as a coding-system identifier in the clinical UI and does not initiate network access.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowAppleShared/AppleFoundation/PairedPatientClinicalSections.swift',
            pattern: 'http://snomed\\.info/sct(?=[",\\s])',
            reason: 'SNOMED CT is rendered as a coding-system identifier in the clinical UI and does not initiate network access.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowAppleShared/AppleFoundation/PairedPatientClinicalSections.swift',
            pattern: 'http://unitsofmeasure\\.org(?=[",\\s])',
            reason: 'UCUM is rendered as a coding-system identifier in the clinical UI and does not initiate network access.',
        },
        {
            path: 'native/MediFlowMac/Sources/MediFlowAppleShared/AppleFoundation/PairedPatientClinicalSections.swift',
            pattern: 'http://hl7\\.org/fhir/sid/icd-(?:10|9-cm)(?=[",\\s])',
            reason: 'ICD coding-system URIs are rendered as identifiers in the clinical UI and do not initiate network access.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/ObservationTrendTests.swift',
            pattern: 'http://unitsofmeasure\\.org',
            reason: 'UCUM appears as a terminology system identifier in synthetic observation trend tests and does not initiate network access.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/PatientReportDocumentTests.swift',
            pattern: 'http://loinc\\.org',
            reason: 'LOINC appears as a terminology system identifier in synthetic patient report fixtures and does not initiate network access.',
        },
        {
            path: 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/PatientReportDocumentTests.swift',
            pattern: 'http://unitsofmeasure\\.org',
            reason: 'UCUM appears as a terminology system identifier in synthetic patient report fixtures and does not initiate network access.',
        },
        {
            path: 'app/api/patients/route.test.ts',
            pattern: '^(?!.*https?://.*https?://).*http://synthetic\\.invalid/api/patients(?=["\\x27`]).*$',
            reason: 'Patient route tests construct synthetic Request objects only; no request is sent to the reserved invalid host.',
        },
        {
            path: 'lib/aifa-update-guide-route.test.ts',
            pattern: '^(?!.*https?://.*https?://).*https://www\\.aifa\\.gov\\.it/open-data(?=["\\x27`]).*$',
            reason: 'AIFA update-guide tests store official Open Data provenance in a synthetic manifest; no provenance URL is fetched.',
        },
        {
            path: 'lib/aifa-update-guide-route.test.ts',
            pattern: '^(?!.*https?://.*https?://).*https://drive\\.aifa\\.gov\\.it/farmaci/confezioni_fornitura\\.csv(?=["\\x27`]).*$',
            reason: 'AIFA update-guide tests observe the fixed feed through a synthetic fetch seam and perform no external download.',
        },
        {
            path: 'lib/aifa-update-guide.test.ts',
            pattern: '^(?!.*https?://.*https?://).*https://example\\.invalid/synthetic\\.csv(?=["\\x27`]).*$',
            reason: 'AIFA update-guide tests use a reserved invalid source URL as synthetic manifest metadata only.',
        },
        {
            path: 'lib/aifa-update-guide.test.ts',
            pattern: '^(?!.*https?://.*https?://).*https://www\\.aifa\\.gov\\.it/copyright(?=["\\x27`]).*$',
            reason: 'AIFA update-guide tests retain the official reuse-terms URL as synthetic metadata and never fetch it.',
        },
        {
            path: 'lib/chatgpt-account/account-product-integration.test.ts',
            pattern: '^(?!.*https?://.*https?://).*https://auth\\.openai\\.com/oauth/authorize\\?state=synthetic-product(?=["\\x27`]).*$',
            reason: 'ChatGPT account integration tests return a synthetic authorization payload; the URL is never opened or sent.',
        },
        {
            path: 'lib/chatgpt-account/account-product.browser.test.mjs',
            pattern: '^(?!.*https?://.*https?://).*https://auth\\.openai\\.com/oauth/authorize\\?state=synthetic-fixture(?=["\\x27`]).*$',
            reason: 'ChatGPT browser tests return a synthetic authorization payload through an injected fetcher with no navigation.',
        },
        {
            path: 'lib/chatgpt-execution/execution-login.test.ts',
            pattern: "^\\s*for \\(const url of \\['http://auth\\.openai\\.com/fixture', 'https://other\\.invalid/fixture', 'https://auth\\.openai\\.com:444/fixture', 'https://user@auth\\.openai\\.com/fixture', 'https://auth\\.openai\\.com/fixture#secret'\\]\\) test\\('device URL is only a validated official server response, not arbitrary navigation', async t => \\{\\s*$",
            reason: 'Execution login tests retain five exact hostile URLs on one synthetic fixture line; the complete line is allowlisted and no URL is opened or fetched.',
        },
        {
            path: 'lib/chatgpt-execution/execution-mac-config.ts',
            pattern: '^(?!.*https?://.*https?://).*https://raw\\.githubusercontent\\.com/openai/codex/3d2ee51ca2d5db578f328aa75e20aa22c0197c9a/codex-rs/core/config\\.schema\\.json(?=["\\x27`]).*$',
            reason: 'Mac execution keeps this exact reviewed source URL pinned to commit 3d2ee51ca2d5db578f328aa75e20aa22c0197c9a; local bytes and SHA-256 are verified and no fetch occurs.',
        },
        {
            path: 'lib/chatgpt-execution/execution-mac-config.ts',
            pattern: '^(?!.*https?://.*https?://).*https://raw\\.githubusercontent\\.com/openai/codex/3d2ee51ca2d5db578f328aa75e20aa22c0197c9a/codex-rs/config/src/loader/mod\\.rs(?=["\\x27`]).*$',
            reason: 'Mac execution keeps this exact reviewed loader source URL pinned to commit 3d2ee51ca2d5db578f328aa75e20aa22c0197c9a; local bytes and SHA-256 are verified and no fetch occurs.',
        },
        {
            path: 'lib/chatgpt-product/product-browser.test.ts',
            pattern: '^(?!.*https?://.*https?://).*https://other\\.invalid(?=["\\x27`]).*$',
            reason: 'ChatGPT product browser tests use a reserved invalid URL only in a synthetic disclosure-corruption fixture.',
        },
        {
            path: 'lib/chatgpt-product/product-production.test.ts',
            pattern: '^(?!.*https?://.*https?://).*https://auth\\.openai\\.com/fixture-only-not-opened(?=["\\x27`]).*$',
            reason: 'ChatGPT product tests use a synthetic verification URL in a mocked response and never open or fetch it.',
        },
        {
            path: 'lib/chatgpt-product/product-production.test.ts',
            pattern: '^(?!.*https?://.*https?://).*https://example\\.invalid(?=["\\x27`]).*$',
            reason: 'ChatGPT product tests use a reserved invalid URL only as a synthetic forbidden-egress fixture.',
        },
        {
            path: 'lib/patient-create-service.test.ts',
            pattern: '^(?!.*https?://.*https?://).*http://synthetic\\.invalid/api/patients(?=["\\x27`]).*$',
            reason: 'Patient service tests construct a synthetic Request object only; no request is sent to the reserved invalid host.',
        },
        {
            path: 'lib/reference-data/repertory-guides-ui.test.ts',
            pattern: '^(?!.*https?://.*https?://).*https://example\\.invalid/invented\\.csv(?=["\\x27`]).*$',
            reason: 'Repertory guide UI tests use a reserved invalid source URL as synthetic metadata only.',
        },
        {
            path: 'lib/reference-data/repertory-guides-ui.test.ts',
            pattern: '^(?!.*https?://.*https?://).*https://www\\.aifa\\.gov\\.it/copyright(?=["\\x27`]).*$',
            reason: 'Repertory guide UI tests retain the official AIFA reuse-terms URL as synthetic metadata and never fetch it.',
        },
    ],
};
