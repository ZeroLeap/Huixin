"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {normalizeSettings,SETTINGS_DEFAULTS}=require("../lib/store");

test("web settings default to current-source native search, preserve explicit disable, and keep fetch off",()=>{
 const defaults=normalizeSettings({});assert.equal(defaults.webTools?.fetch.enabled,false);assert.equal(defaults.webTools?.search.enabled,true);assert.equal(defaults.webTools.search.driver,"native_auto");assert.equal(SETTINGS_DEFAULTS.webTools?.fetch.enabled,false);
 const disabled=normalizeSettings({webTools:{search:{enabled:false},fetch:{enabled:false}}});assert.equal(disabled.webTools.search.enabled,false);assert.equal(normalizeSettings(disabled).webTools.search.enabled,false);
 const config={version:1,fetch:{enabled:true,allowedDomains:["EXAMPLE.test"],maxAgeSeconds:0},search:{enabled:true,driver:"searxng",endpoint:"https://search.example.invalid",credentialRef:"synthetic-internal-reference",allowedDomains:["example.test"],maxAgeSeconds:60,language:"zh-CN",safeSearch:2,engines:["synthetic"]}};
 const settings=normalizeSettings({webTools:config});assert.equal(settings.webTools?.search.enabled,true);assert.equal(settings.webTools.search.endpoint,"https://search.example.invalid/");assert.deepEqual(settings.webTools.fetch.allowedDomains,["example.test"]);assert.equal(settings.webTools.search.credentialRef,"synthetic-internal-reference");
 assert.deepEqual(normalizeSettings(settings).webTools,settings.webTools);
});

test("malformed persisted web settings fail closed with a durable safe warning",()=>{
 const out=normalizeSettings({webTools:{search:{enabled:true,endpoint:"https://synthetic-user:PRIVATE_MARKER@example.invalid/?token=PRIVATE_MARKER"}}});assert.equal(out.webTools?.search.enabled,false);assert.equal(out.webTools?.fetch.enabled,false);assert.equal(out.webToolsWarning?.code,"WEB_CONFIGURATION_INVALID");assert.equal(JSON.stringify(out).includes("PRIVATE_MARKER"),false);assert.equal(normalizeSettings(out).webToolsWarning?.code,"WEB_CONFIGURATION_INVALID");
});
