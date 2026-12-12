'use strict';
const { appendFileSync } = require('node:fs');
const createTransport = require('../../src/jobfill-transport.cjs');

const url = 'https://example.test/draft';
const fields = ['first','second'].map((name,index) => ({
  selector:'#'+name, ref:'e'+(index+1), label:name, tagName:'input', type:'text', value:'', currentValue:''
}));

function makeClient(log, code, message) {
  return {
    ws: { readyState:1 }, client:'test', sessionId:'fault-test',
    async call(method, params) {
      if (method === 'tabs' && params.action === 'list') return {tabs:[{tabId:9,url,occupiedByAnotherSession:false}]};
      if (method === 'tabs' && params.action === 'select') return {tabId:9,ownershipVerified:true};
      if (method === 'snapshot') return {url,title:'Test',snapshotId:'s1',fields};
      if (method === 'query' || method === 'eval') return {value:''};
      if (method === 'type' || method === 'fill') {
        appendFileSync(log,JSON.stringify(params)+'\n');
        throw Object.assign(new Error(message),{code});
      }
      throw new Error('Unexpected test method '+method);
    }
  };
}
module.exports = () => createTransport({client:makeClient(process.env.PBS_TEST_LOG,process.env.PBS_TEST_ERROR,process.env.PBS_TEST_MESSAGE)});
module.exports.makeClient = makeClient;
module.exports.url = url;
