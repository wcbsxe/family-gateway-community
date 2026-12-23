'use strict';
const http = require('node:http');

class FamilyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// 仅访问固定的回环服务，不跟随重定向，不沿用客户端请求头。
function readLocal(port, path, headers, signal, payload, parseError = false) {
  return new Promise((resolve, reject) => {
    const endpoint=typeof port==='string'?{socketPath:port}:{host:'127.0.0.1',port};
    const req = http.request({...endpoint, path, headers, signal,
      method:payload?'POST':'GET'}, res => {
      res.on('error', reject);
      const isJson = /^application\/json\b/i.test(res.headers['content-type'] || '');
      const readErr = parseError && res.statusCode >= 400 && res.statusCode < 500 && isJson;
      if ((res.statusCode !== 200 || !isJson) && !readErr) {
        res.destroy();
        return resolve({status:res.statusCode});
      }
      const limit = readErr ? 4096 : 1024 * 1024;
      const parts = [];
      let bytes = 0;
      let overflow = false;
      res.on('data', part => {
        bytes += part.length;
        if (bytes > limit) {
          if (readErr) {
            overflow = true;
            return res.destroy();
          }
          return res.destroy(new Error('response too large'));
        }
        parts.push(part);
      });
      res.on('end', () => {
        try {
          resolve({status:res.statusCode, body:JSON.parse(Buffer.concat(parts).toString('utf8'))});
        } catch (err) {
          if (readErr) return resolve({status:res.statusCode});
          reject(err);
        }
      });
      if (readErr) {
        res.on('close', () => {
          if (overflow) resolve({status:res.statusCode});
        });
      }
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function identity(req, port, signal) {
  const values = req.headersDistinct.authorization || [];
  const denied = () => new FamilyError(401, '请重新登录家庭组');
  if (values.length !== 1 || !/^Bearer [^\s,]+$/i.test(values[0])) throw denied();
  const headers = {authorization:values[0]};
  async function verify(path) {
    const {status, body} = await readLocal(port, path, headers, signal);
    if (status === 401 || status === 403 || body?.success === false) throw denied();
    if (status !== 200 || body?.success !== true) throw new Error('identity unavailable');
    return body.data;
  }
  // /self 也接受部分个人访问令牌。先要求有效浏览器会话。
  const sessions = await verify('/api/user/sessions');
  if (!Array.isArray(sessions) || !sessions.some(s => s?.current === true)) throw denied();
  const user = await verify('/api/user/self');
  if (!Number.isSafeInteger(user?.id) || user.id <= 0 || user.status !== 1) throw denied();
  const expected = req.headers['new-api-user'];
  if (expected !== undefined && expected !== String(user.id)) throw denied();
  return {member:String(user.id),group:user.group,role:user.role,admin:user.id===1 && user.role===100};
}

async function memberId(...args) {return (await identity(...args)).member}
module.exports = {FamilyError, memberId, identity, readLocal};
