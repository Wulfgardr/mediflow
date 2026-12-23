export const LOCAL_UI_INTENT = Object.freeze({
  search: 'search',
  identity: 'identity',
  history: 'history',
  prescribing: 'prescribing',
  new_patient_from_documents: 'new_patient_from_documents',
});

export const isLocalUiIntent = value => typeof value === 'string' && Object.hasOwn(LOCAL_UI_INTENT, value);
