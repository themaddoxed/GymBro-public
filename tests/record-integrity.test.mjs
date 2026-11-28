import assert from 'node:assert/strict';
import test from 'node:test';

function isExpected(change) {
  if (!change || change.result === 'failed' || change.result === 'cancelled') return true;
  if (change.result !== 'applied') return false;

  return change.retainsSet === true;
}

function summarizePilot({ attempts = [], checks = [] }) {
  const failedAttempts = new Set();
  const confirmedLosses = new Set();

  for (const { attemptId, result } of attempts) {
    if (result === 'failed') failedAttempts.add(attemptId);
  }

  for (const { dataScope, setId, wasConfirmed, change, read } of checks) {
    if (wasConfirmed && isExpected(change) && read === 'missing') {
      confirmedLosses.add(JSON.stringify([dataScope, setId]));
    }
  }

  return { saveErrors: failedAttempts.size, confirmedLosses: confirmedLosses.size };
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
  assert.deepEqual(summarizePilot({ attempts, checks }), { saveErrors: 1, confirmedLosses: 0 });
});

test('При потере ответа повтор находит исходную запись', () => {
  const attempts = [
    { attemptId: 'try-1', result: 'failed', source: 'interface' },
    { attemptId: 'try-2', result: 'already-saved' },
  ];
  const checks = [{ ...missingSet, read: 'present' }];
  assert.deepEqual(summarizePilot({ attempts, checks }), { saveErrors: 1, confirmedLosses: 0 });
});

test('Два отказа записи без подтверждения учитываются как две ошибки', () => {
  const attempts = [
    { attemptId: 'try-1', result: 'failed' },
    { attemptId: 'try-2', result: 'failed' },
  ];
  const checks = [{ ...missingSet, wasConfirmed: false }];
  assert.deepEqual(summarizePilot({ attempts, checks }), { saveErrors: 2, confirmedLosses: 0 });
});

test('Повторное полное чтение не увеличивает число потерь одного подхода', () => {
  const checks = [missingSet, { ...missingSet }];
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 1 });
});

test('Подходы с одинаковым ID из независимых данных учитываются раздельно', () => {
  const checks = [missingSet, { ...missingSet, dataScope: 'pilot-data-b' }];
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 2 });
});

test('Применённая операция исключила подход из ожидаемого набора', () => {
  const checks = [{ ...missingSet, change: { result: 'applied', retainsSet: false } }];
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 0 });
});

test('Ранее сохранённый подход из принятого набора для замены отсутствует после записи', () => {
  const checks = [{
    ...missingSet,
    dataScope: 'replacement-data',
    change: { result: 'applied', retainsSet: true },
  }];
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 1 });
});

for (const result of ['failed', 'cancelled']) {
  test(`Исходная запись остаётся ожидаемой при исходе операции ${result}`, () => {
    const checks = [{ ...missingSet, change: { result, retainsSet: false } }];
    assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 1 });
  });
}

test('Неясная область замены оставляет случай на проверку', () => {
  const checks = [{ ...missingSet, change: { result: 'applied' } }];
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 0 });
});

test('Неполное чтение оставляет случай на проверку до полного чтения', () => {
  const checks = [{ ...missingSet, read: 'incomplete' }];
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 0 });

  checks.push(missingSet);
  assert.deepEqual(summarizePilot({ checks }), { saveErrors: 0, confirmedLosses: 1 });
});
