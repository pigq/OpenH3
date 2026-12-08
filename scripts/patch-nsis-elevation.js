const silentElevation =
  /^(?<indent>[ \t]+)!insertmacro UAC_RunElevated(?<eol>\r?\n)\k<indent>\$\{Switch\} \$0(?=\r?$)/gm;

function elevationHooks(indent, eol) {
  return [
    '!ifmacrodef AIONUI_LOG_ELEVATION_REQUEST',
    '  !insertmacro AIONUI_LOG_ELEVATION_REQUEST',
    '!endif',
    '!insertmacro UAC_RunElevated',
    '!ifmacrodef AIONUI_LOG_ELEVATION_RESULT',
    '  !insertmacro AIONUI_LOG_ELEVATION_RESULT',
    '!endif',
    '${Switch} $0',
  ]
    .map((line) => indent + line)
    .join(eol);
}

// Leave the stock UAC call, switch and branches in place. A changed template
// must be reviewed before this build can claim to emit elevation diagnostics.
function patchNsisElevation(source) {
  const matches = Array.from(source.matchAll(silentElevation));
  if (source.includes('AIONUI_LOG_ELEVATION_REQUEST') || source.includes('AIONUI_LOG_ELEVATION_RESULT')) {
    const request = source.match(/^(?<indent>[ \t]+)!ifmacrodef AIONUI_LOG_ELEVATION_REQUEST(?<eol>\r?\n)/m);
    if (
      matches.length === 0 &&
      request &&
      source.split(elevationHooks(request.groups.indent, request.groups.eol)).length === 2
    ) {
      return source;
    }
  } else if (matches.length === 1) {
    const { indent, eol } = matches[0].groups;
    return source.replace(matches[0][0], () => elevationHooks(indent, eol));
  }
  throw new Error('electron-builder NSIS silent elevation template changed. Review the installer elevation log hooks.');
}

module.exports = { patchNsisElevation };
