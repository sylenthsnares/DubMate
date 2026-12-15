// Test-only WebView2 instrumentation in a disposable installation.
(async () => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const report = async body => {
    const response = await fetch('/verification-probe', {
      method: 'POST', headers: {'Content-Type':'application/json'}, body:JSON.stringify(body)
    });
    if (!response.ok) throw Error('Probe unavailable');
  };
  try {
    while (document.querySelector('#input-room-code')?.value !== 'DUB-1234') await delay(100);
    const app = window.dubMateApp;
    const audio = app.audio;
    const context = audio.initContext();
    await context.resume();
    const tone = context.createOscillator();
    tone.frequency.value = 440;
    const output = context.createMediaStreamDestination();
    tone.connect(output);
    tone.start();
    audio.requestMicrophone = async () => (audio.stream = output.stream);
    await audio.startRecording();
    app.setRecordState('recording');
    const start = performance.now();
    await delay(1600);
    const before = audio.audioChunks.length;
    await report({stage:'recording', before});
    await delay(8500);
    const after = audio.audioChunks.length;
    const elapsed = (performance.now() - start) / 1000;
    const state = audio.mediaRecorder.state;
    const {audioBuffer,blob} = await audio.stopRecording();
    tone.stop();
    const channel = audioBuffer.getChannelData(0);
    const width = Math.floor(audioBuffer.sampleRate/10);
    let gaps = 0;
    for(let i=width; i+width<channel.length; i+=width) {
      let energy = 0;
      for (let j=i; j<i+width; j++) energy += channel[j]**2;
      if(energy/width < .005) gaps++;
    }
    await report({stage:'complete', before, after, state, elapsed, duration:audioBuffer.duration,
      gaps, bytes:blob.size, code:document.querySelector('#input-room-code').value});
  } catch (e) { await report({stage:'error', error:String(e)}); }
})();
