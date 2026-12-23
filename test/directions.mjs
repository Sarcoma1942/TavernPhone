// How a reply with [directions] is cut into lines, as it arrives letter by letter.
import fs from 'node:fs';
(0, eval)(fs.readFileSync(new URL('../assets/speech.js', import.meta.url), 'utf8')); const { Splitter, withoutDirections } = globalThis.Speech;
let fails = 0; const same = (n, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) fails++; console.log((ok ? 'PASS ' : 'FAIL ') + n, ok ? '' : JSON.stringify({ got, want })); };
const lines = (t) => { const s = new Splitter('Ann'), out = []; for (let i = 1; i <= t.length; i++) out.push(...s.take(t.slice(0, i), false)); out.push(...s.take(t, true)); return out.map((p) => [p.direction, p.text]); };
same('one direction for all of it', lines('[teasing, trying not to laugh] Oh, you did not. Tell me everything right now!'), [['teasing, trying not to laugh', 'Oh, you did not.'], ['teasing, trying not to laugh', 'Tell me everything right now!']]);
same('a change partway', lines('[warm] Hi you. Oh. [suddenly worried. whispering] Wait, did you hear that noise?'), [['warm', 'Hi you.'], ['warm', 'Oh.'], ['suddenly worried. whispering', 'Wait, did you hear that noise?']]);
same('on lines of their own', lines('[softly]\nHello there.\n[brighter]\nHow are you doing today?'), [['softly', 'Hello there.'], ['brighter', 'How are you doing today?']]);
same('after the name', lines('Ann: [sad] I miss you.'), [['sad', 'I miss you.']]);
same('in the middle of a sentence', lines('Well [sighs] I suppose so. That is all there is to it.'), [['', 'Well I suppose so.'], ['sighs', 'That is all there is to it.']]);
same('without a space', lines('[calm] Hello.[urgent] Come over here right now.'), [['calm', 'Hello.'], ['urgent', 'Come over here right now.']]);
same('none at all', lines('Hello. This is a normal sentence with nothing.'), [['', 'Hello.'], ['', 'This is a normal sentence with nothing.']]);
same('a bracket that never closes', lines('[oops never closed. And it goes on. ' + 'Really it does keep going here. '.repeat(5)).length > 1, true);
same('commas in a direction', lines('[teasing, warm, slow] so I was walking down the road past the old church and the bakery, and then out of nowhere comes this enormous dog that just sits on my foot.')[0], ['teasing, warm, slow', 'so I was walking down the road past the old church and the bakery,']);
same('taken out of the text', withoutDirections('[a] Hi.\n[b] Yes [link](x) ok'), 'Hi.\nYes [link](x) ok');
console.log(fails ? 'FAILED' : 'ALL PASSED'); process.exit(fails ? 1 : 0);
