import * as url from 'url'
import config from '../webpack.plugin.config.mjs'

export default () => config({
    name: 'agents',
    dirname: url.fileURLToPath(new URL('.', import.meta.url)),
})
