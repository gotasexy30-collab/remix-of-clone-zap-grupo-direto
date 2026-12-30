import { describe, expect, it } from 'vitest';
import { getPixPollingDelay } from './pixPolling';

describe('getPixPollingDelay', () => {
  it('verifica a cada 3 segundos no primeiro minuto', () => {
    expect(getPixPollingDelay(0)).toBe(3_000);
    expect(getPixPollingDelay(59_999)).toBe(3_000);
  });

  it('verifica a cada 6 segundos até completar 3 minutos', () => {
    expect(getPixPollingDelay(60_000)).toBe(6_000);
    expect(getPixPollingDelay(179_999)).toBe(6_000);
  });

  it('verifica a cada 10 segundos depois de 3 minutos', () => {
    expect(getPixPollingDelay(180_000)).toBe(10_000);
    expect(getPixPollingDelay(720_000)).toBe(10_000);
  });
});

it('reduz consultas ao banco para Onix sem alterar Nexus', () => {
  expect(getPixPollingDelay(0,'onix_tx')).toBe(6000);
  expect(getPixPollingDelay(60000,'onix_tx')).toBe(12000);
  expect(getPixPollingDelay(180000,'onix_tx')).toBe(20000);
  expect(getPixPollingDelay(0,'nexus-tx')).toBe(3000);
});
