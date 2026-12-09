export function installerNames(version, arch = 'x64') {
	const suffix = version.includes('-') ? `-${version}` : '';
	return {
		user: `ApotheosysIDE-Setup-${arch}${suffix}.exe`,
		system: `ApotheosysIDE-SystemSetup-${arch}${suffix}.exe`,
		linux: `ApotheosysIDE-linux-${arch}${suffix}.tar.gz`
	};
}
