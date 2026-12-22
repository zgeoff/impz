interface PoolSettings {
  readonly IMP_ELASTIC_POOL_PAGES: 'on' | 'off';
  readonly IMP_HUGE_PAGES: 'off' | '2M';
}

export function isElasticPoolOn(settings: Readonly<PoolSettings>): boolean {
  if (settings.IMP_ELASTIC_POOL_PAGES === 'off') {
    return false;
  }

  if (settings.IMP_HUGE_PAGES !== '2M') {
    throw new Error('IMP_ELASTIC_POOL_PAGES=on needs IMP_HUGE_PAGES=2M');
  }

  return true;
}
