import assert from 'node:assert/strict';
import test from 'node:test';
import {parseSiteUrl,siteFlags} from '../extension/access-policy.js';

test('new installations can operate ordinary sites; data capture and cross-origin frames are separate',()=>{
  const flags=siteFlags(undefined);
  assert.equal(flags.scripts,true);
  assert.equal(flags.debug,true);
  for(const key of ['network','post','downloads','frames'])assert.equal(flags[key],false);
  assert.equal(parseSiteUrl('https://careers.example.org/apply').hostname,'careers.example.org');
  for(const url of ['chrome://settings','file:///profile','https://chromewebstore.google.com/detail/example'])assert.equal(parseSiteUrl(url),null);
});

test('blocking and saved site choices take precedence over installation defaults',()=>{
  assert.equal(siteFlags(undefined,false),null);
  assert.equal(siteFlags({blocked:true,debug:true},true),null);
  const previous=siteFlags({scripts:false,debug:true});
  assert.equal(previous.scripts,false);
  assert.equal(previous.debug,true);
  assert.equal(previous.network,true);
  assert.equal(previous.post,false);
  const current=siteFlags({scripts:true,debug:true,post:false,network:false},false);
  assert.equal(current.debug,true);
  assert.equal(current.post,false);
  assert.equal(current.network,false);
});
