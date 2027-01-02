// Final headline check and app city codes: each case is a story that really reached the app, or a good story that must still pass.
import assert from "node:assert/strict";
import { toAppCityCode, fromAppCityCode } from "../src/app-city-codes.js";
import { publishGuardReason } from "../src/publish-guard.js";
import { isNativeLanguageForCity, isNewsSearchFeedUrl, unwrapNewsSearchLink } from "../src/index.js";
const a=(c,t,l="")=>toAppCityCode({cityCode:c,title:t,newsLink:l});
const checks=[
 [a("bangalore","x"),"bengaluru"],[a("delhi","x"),"delhi_city"],[a("gurugram","x"),"gurugram"],[a("noida","Greater Noida authority approves 5 housing schemes"),"greater_noida"],
 [a("noida","Noida authority approves plots"),"noida"],[a("noida","Noida and Greater Noida get metro push"),"noida"],[a("noida","Greater Noida West: Noida Extension towers get OC"),"greater_noida"],
 [fromAppCityCode("bengaluru"),"bangalore"],[fromAppCityCode("greater_noida"),"noida"],[fromAppCityCode("mumbai"),"mumbai"],
 [publishGuardReason({title:"VB Group secures INR 125 crore construction finance for Veer Hills project in Thane"}),""],
 [publishGuardReason({title:"DLF launches luxury project in Gurugram"}),""],
 [publishGuardReason({title:"Ban on construction lifted in Sector 45"}),""],
 [publishGuardReason({title:"Home loan rates fall in interest rates boost demand"}),""],
 [publishGuardReason({title:"Housing sales fall 8% in Q4"}),"negative headline"],
 [publishGuardReason({title:"Leadership Updates Archives"}),"menu or archive page, not a story"],
 [publishGuardReason({title:"Old story",publishedAt:new Date(Date.now()-10*864e5).toISOString()}),"older than 7 days"],
 [publishGuardReason({title:"Old story",publishedAt:new Date(Date.now()-10*864e5).toISOString()},{backfill:true}),""],
 [publishGuardReason({title:"नोएडा में नई आवासीय योजना"}),""],
 [publishGuardReason({title:"नोएडा में नई आवासीय योजना"},{blockHindi:true}),"Hindi/Devanagari headline (admin setting blocks Hindi)"],
 [publishGuardReason({title:"Airport expansion boosts Jewar land prices"}),""],
  [unwrapNewsSearchLink("http://www.bing.com/news/apiclick.aspx?ref=FexRss&url=https%3a%2f%2fwww.hindustantimes.com%2fcities%2fgurugram-news%2fabc.html&c=1"), "https://www.hindustantimes.com/cities/gurugram-news/abc.html"],
  [unwrapNewsSearchLink("https://www.hindustantimes.com/a.html"), "https://www.hindustantimes.com/a.html"],
  [isNewsSearchFeedUrl("https://www.bing.com/news/search?q=noida&format=rss"), true],
  [isNewsSearchFeedUrl("https://realty.economictimes.indiatimes.com/rss/topstories"), false],
  [publishGuardReason({title:"Sukhu launches cashless health cover for 10 lakh families"}), "headline is not about real estate"],
  [publishGuardReason({title:"CPM submits docus in AKG Centre land row"}), "negative headline"],
  [publishGuardReason({title:"New row houses launched in Sector 85"}), ""],
  [publishGuardReason({title:"लखनऊ में 2092 आवासीय प्लॉट के लिए जल्द होगा रजिस्ट्रेशन"}), ""],
  [publishGuardReason({title:"Special TET answer key: विशेष शिक्षक पात्रता परीक्षा की उत्तरकुंजी जारी"}), "headline is not about real estate"],
  [publishGuardReason({title:"नोएडा में अवैध निर्माण पर चला बुलडोजर"}), "negative headline"],
  [isNativeLanguageForCity({cityCode:"lucknow",title:"लखनऊ में नई आवासीय योजना शुरू"}), true],
  [isNativeLanguageForCity({cityCode:"chennai",title:"लखनऊ में नई आवासीय योजना शुरू"}), false],
  [isNativeLanguageForCity({cityCode:"chennai",title:"சென்னையில் புதிய குடியிருப்பு திட்டம்"}), true],
  [isNativeLanguageForCity({cityCode:"bangalore",title:"ಬೆಂಗಳೂರು ರಿಯಲ್ ಎಸ್ಟೇಟ್ ಹೊಸ ಯೋಜನೆ"}), true],
  [isNativeLanguageForCity({cityCode:"mumbai",title:"Mumbai gets new housing project"}), false],
  [publishGuardReason({title:"Chandigarh’s 2027 infrastructure push faces an execution test"}), "negative headline"],
  [publishGuardReason({title:"Metro project stuck as land dispute drags on"}), "negative headline"],
  [publishGuardReason({title:"मेट्रो परियोजना अधर में लटकी"}), "negative headline"],
  [publishGuardReason({title:"Godrej Properties launches 300-unit tower in Sector 89"}), ""],
  [publishGuardReason({title:"YEIDA to test new plot scheme lottery in March"}), ""],
];
checks.forEach(([got, want], i) => assert.equal(got, want, `case ${i}`));
console.log(`Publish guard and app city code regression passed: ${checks.length} cases.`);
