// Um Chrome parado em about:blank baixa 42-50 MB em 30 s: modelos do
// optimization guide, dicionário de corretor, variations seed e atualizações de
// componente. Nada disso toca a certidão, e tudo isso é carregado em memória
// depois de baixado. A lista é a mesma validada no captcha-solver, onde levou o
// download de 49-54 MB para 2,4-4,8 MB com os mesmos logins passando.
export const CHROME_BACKGROUND_ARGS = [
  '--disable-features=OptimizationHints,OptimizationGuideModelDownloading,MediaRouter',
  '--disable-component-update',
  '--disable-spell-checking',
  '--disable-background-networking',
  '--disable-default-apps',
  '--disable-domain-reliability',
  '--disable-sync',
  '--metrics-recording-only',
  '--no-pings',
];
