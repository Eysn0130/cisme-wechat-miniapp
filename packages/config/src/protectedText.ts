import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs';

/** Only explicitly configured files are opened. No secret-directory discovery,
 * symlink following or writable-by-other-user approval files. */
export function protectedText(path:string):string{
  if(!path.startsWith('/')||path.includes('\0'))throw new Error('FAIL_CLOSED:PROTECTED_PATH_REQUIRED');
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const s=fstatSync(fd);
    if(!s.isFile()||s.size>65536||(s.mode&0o077)!==0||
      (typeof process.getuid==='function'&&s.uid!==process.getuid()&&s.uid!==0))
      throw new Error('FAIL_CLOSED:PROTECTED_FILE_PERMISSIONS');
    return readFileSync(fd,'utf8');
  }finally{closeSync(fd);}
}
