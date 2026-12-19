const { stripTypeScriptTypes } = require('node:module');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function load(file) {
  return stripTypeScriptTypes(fs.readFileSync(path.join(__dirname,'../supabase/functions/training-log',file),'utf8')
    .replace(/^import .*$/gm,'').replace(/^export /gm,''));
}
const registerCharts = vm.runInNewContext(load('chart-view.ts')+'\n'+load('charts.ts')+'\nregisterCharts',{z:require('zod').z});
function harness(read) {
  const server = {
    registerResource(name,uri,config,get){this.resource={uri,config,get};},
    registerTool(name,config,handler){
      this.name=name;
      this.config=config;
      this.run=async input=>JSON.parse(JSON.stringify(await handler(config.inputSchema.parse(input))));
    }
  };
  registerCharts(server,read);
  return server;
}
module.exports={harness,registerCharts};
