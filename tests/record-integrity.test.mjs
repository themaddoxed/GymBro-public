import assert from 'node:assert/strict';
import test from 'node:test';

function expectedPresence(dataScope, setId, change) {
  if (!change || change.result === 'failed' || change.result === 'cancelled') return true;
  if (change.result !== 'applied' || change.dataScope === undefined) return undefined;
  if (change.dataScope !== dataScope) return true;

  switch (change.kind) {
    case 'delete':
      return change.affectedSetIds && !change.affectedSetIds.includes(setId);
    case 'reset':
      return false;
    case 'replace':
      return change.acceptedSetIds?.includes(setId);
    default:
      return undefined;
  }
}

function summarizePilot({ attempts = [], checks = [] }) {
  const failedAttempts = new Set();
  const confirmedLosses = new Set();
  const openCases = new Set();

  for (const { attemptId, result } of attempts) {
    if (result === 'failed') failedAttempts.add(attemptId);
  }

  for (const { dataScope, setId, wasConfirmed, change, read } of checks) {
    if (!wasConfirmed) continue;

    const key = JSON.stringify([dataScope, setId]);
    if (confirmedLosses.has(key)) continue;

    const expected = expectedPresence(dataScope, setId, change);
    if (expected === undefined || (read !== 'present' && read !== 'missing')) {
      openCases.add(key);
      continue;
    }

    openCases.delete(key);
    if (expected && read === 'missing') confirmedLosses.add(key);
  }

  return {
    saveErrors: failedAttempts.size,
    confirmedLosses: confirmedLosses.size,
    openCases: openCases.size,
  };
}

const missingSet = {
  dataScope: 'pilot-data-a',
  setId: 'set-3',
  wasConfirmed: true,
  read: 'missing',
};

test('Успешный повтор подхода сохраняет одну ошибку прерванной записи', () => {
  const attempts = [
    { attemptId: 'try-1', result: 'failed', source: 'transaction' },
    { attemptId: 'try-1', result: 'failed', source: 'interface' },
    { attemptId: 'try-2', result: 'saved' },
  ];
  const checks = [{ ...missingSet, read: 'present' }];
  assert.deepEqual(summarizePilot({ attempts, checks }), { saveErrors: 1, confirmedLosses: 0, openCases: 0 });
});

test('При потере ответа повтор находит исходную запись', () => {
  const attempts = [
    { attemptId: 'try-1', result: 'failed', source: 'interface' },
    { attemptId: 'try-2', result: 'already-saved' },
  ];
  const checks = [{ ...missingSet, read: 'present' }];
  assert.deepEqual(summarizePilot({ attempts, checks }), { saveErrors: 1, confirmedLosses: 0, openCases: 0 });
});

test('Два отказа записи без подтверждения учитываются как две ошибки', () => {
  const attempts = [
    { attemptId: 'try-1', result: 'failed' },
    { attemptId: 'try-2', result: 'failed' },
  ];
  const checks = [{ ...missingSet, wasConfirmed: false }];
  assert.deepEqual(summarizePilot({ attempts, checks }), { saveErrors: 2, confirmedLosses: 0, openCases: 0 });
});

test('Повторное полное чтение не увеличивает число потерь одного подхода', () => {
  const checks = [missingSet, { ...missingSet }];
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 1, openCases: 0 });
});

test('Подходы с одинаковым ID из независимых данных учитываются раздельно', () => {
  const checks = [missingSet, { ...missingSet, dataScope: 'pilot-data-b' }];
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 2, openCases: 0 });
});

test('Применённое удаление объясняет отсутствие только затронутого подхода', () => {
  const change = {
    kind: 'delete',
    result: 'applied',
    dataScope: missingSet.dataScope,
    affectedSetIds: [missingSet.setId],
  };
  const deleted = { ...missingSet, change };
  const untouched = { ...missingSet, change, setId: 'set-4' };
  assert.deepEqual(summarizePilot({ checks: [deleted] }), { saveErrors: 0, confirmedLosses: 0, openCases: 0 });
  assert.deepEqual(summarizePilot({ checks: [untouched] }), { saveErrors: 0, confirmedLosses: 1, openCases: 0 });
  assert.deepEqual(summarizePilot({ checks: [deleted, untouched] }), { saveErrors: 0, confirmedLosses: 1, openCases: 0 });
});

test('Применённый сброс ограничен своим набором данных', () => {
  const change = { kind: 'reset', result: 'applied', dataScope: missingSet.dataScope };
  const reset = { ...missingSet, change };
  const untouched = { ...missingSet, change, dataScope: 'pilot-data-b' };
  assert.deepEqual(summarizePilot({ checks: [reset] }), { saveErrors: 0, confirmedLosses: 0, openCases: 0 });
  assert.deepEqual(summarizePilot({ checks: [reset, untouched] }), { saveErrors: 0, confirmedLosses: 1, openCases: 0 });
});

test('Применённая замена объясняет отсутствие подхода вне принятого набора', () => {
  const change = { kind: 'replace', result: 'applied', dataScope: missingSet.dataScope, acceptedSetIds: [] };
  assert.deepEqual(summarizePilot({ checks: [{ ...missingSet, change }] }), {
    saveErrors: 0, confirmedLosses: 0, openCases: 0,
  });
});

test('Ранее сохранённый подход из принятого набора для замены отсутствует после записи', () => {
  const change = {
    kind: 'replace',
    result: 'applied',
    dataScope: missingSet.dataScope,
    acceptedSetIds: [missingSet.setId],
  };
  assert.deepEqual(summarizePilot({ checks: [{ ...missingSet, change }] }), {
    saveErrors: 0, confirmedLosses: 1, openCases: 0,
  });
});

for (const result of ['failed', 'cancelled']) {
  test(`Исходная запись остаётся ожидаемой при исходе операции ${result}`, () => {
    const change = { kind: 'reset', result, dataScope: missingSet.dataScope };
    assert.deepEqual(summarizePilot({ checks: [{ ...missingSet, change }] }), {
      saveErrors: 0, confirmedLosses: 1, openCases: 0,
    });
  });
}

test('Неясная область замены оставляет один случай до уточнения и полного чтения', () => {
  const change = { kind: 'replace', result: 'applied', acceptedSetIds: [missingSet.setId] };
  const unclear = { ...missingSet, change };
  const checks = [unclear];
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 0, openCases: 1 });

  checks.push({ ...unclear });
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 0, openCases: 1 });

  checks.push({ ...missingSet, change: { ...change, dataScope: missingSet.dataScope } });
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 1, openCases: 0 });
});

test('Неполное чтение оставляет один случай до полного чтения', () => {
  const incomplete = { ...missingSet, read: 'incomplete' };
  const checks = [incomplete];
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 0, openCases: 1 });

  checks.push({ ...incomplete });
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 0, openCases: 1 });

  const present = { ...missingSet, read: 'present' };
  assert.deepEqual(summarizePilot({ checks: [...checks, present] }), {
    saveErrors: 0, confirmedLosses: 0, openCases: 0,
  });

  checks.push(missingSet);
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 1, openCases: 0 });

  checks.push({ ...incomplete });
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 1, openCases: 0 });
});
