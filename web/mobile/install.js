const status=document.querySelector('#install-status');
try {
  const response=await fetch('/api/mobile/install');
  const data=await response.json();
  if (!response.ok) throw new Error(data.error);
  document.querySelector('#qr-image').src=data.image;
  const link=document.querySelector('#qr-url');
  link.href=data.url;
  link.textContent=data.url;
  document.querySelector('#qr').hidden=false;
  status.hidden=true;
} catch (error) {
  status.textContent=error.message||'暂时无法生成安装二维码。';
}
