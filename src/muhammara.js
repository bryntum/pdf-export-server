const fs = require('fs');
const path = require('path');
const { createMuhammara } = require('@muhammara/native-core');

// muhammara is a native addon. Its binary is downloaded by scripts/install-muhammara.js when dependencies are
// installed, the JavaScript part comes from @muhammara/native-core. This is what @muhammara/native package does,
// except that it locates and installs the binary with @mapbox/node-pre-gyp, which the server does not need.
const bindingPath = path.join(__dirname, '..', 'vendor', 'muhammara', 'muhammara.node');

if (!fs.existsSync(bindingPath)) {
    throw new Error(`muhammara binary is not found at ${bindingPath}. Run \`npm run install-muhammara\` to download it.`);
}

module.exports = createMuhammara(require(bindingPath));
