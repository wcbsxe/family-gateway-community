'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {memberId} = require('../family-auth');

test('身份来自当前网页登录，不转发浏览器自报身份', async t => {
  const seen = [];
  const server = http.createServer((req,res) => {
    seen.push(req);
    const token = req.headers.authorization;
    const sessions = req.url === '/api/user/sessions';
    const data = sessions ? [{current:token !== 'Bearer stale'}] :
      {id:7,status:token === 'Bearer disabled' ? 2 : 1};
    res.writeHead(token === 'Bearer revoked' ? 401 : 200, {'content-type':'application/json'});
    res.end(JSON.stringify({success:true,data}));
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const verify = (values,expected) => memberId({
    headersDistinct:{authorization:values},
    headers:{'new-api-user':expected,'x-family-member':'8',cookie:'ignore'}
  },server.address().port,AbortSignal.timeout(3000));
  for (const values of [[],['Basic x'],['Bearer x','Bearer y']]) {
    await assert.rejects(verify(values), {status:401});
  }
  assert.equal(seen.length,0);
  assert.equal(await verify(['Bearer active'],'7'),'7');
  assert.deepEqual(seen.map(r => r.url),['/api/user/sessions','/api/user/self']);
  for (const r of seen) {
    assert.equal(r.headers.cookie,undefined);
    assert.equal(r.headers['x-family-member'],undefined);
  }
  for (const value of ['stale','disabled','revoked']) {
    await assert.rejects(verify(['Bearer '+value]),{status:401});
  }
  await assert.rejects(verify(['Bearer active'],'8'),{status:401});
});
