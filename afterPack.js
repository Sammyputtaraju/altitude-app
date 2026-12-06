const path = require('path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;
  const { rcedit } = require('rcedit');
  const exePath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`);
  const icoPath = path.join(__dirname, 'icon.ico');
  await rcedit(exePath, {
    icon: icoPath,
    'version-string': {
      ProductName: 'Altitude',
      FileDescription: 'Altitude — Ambient Flight Focus Timer',
      CompanyName: 'Altitude'
    }
  });
};
