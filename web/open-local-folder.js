export async function openLocalFolder(path) {
  try {
    const response = await fetch('/api/open-folder', {
      method:'POST',
      headers:{ 'content-type':'application/json' },
      body:JSON.stringify({ path })
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(data?.error || 'Could not open folder');
    }
  } catch (error) {
    alert(error.message);
  }
}
