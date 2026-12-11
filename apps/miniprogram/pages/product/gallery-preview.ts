/** The native preview viewer needs readable file URLs for bundled photos. */
export async function productGalleryPreviewUrls(sources: string[]): Promise<string[]> {
  return Promise.all(sources.map(async source => {
    const file = /^\/pages\/product\/assets\/([a-z0-9-]+\.jpg)$/.exec(source)?.[1];
    if (!file) return source;

    const fs = wx.getFileSystemManager();
    const destPath = `${wx.env.USER_DATA_PATH}/cisme-product-preview-${file}`;
    return new Promise<string>((resolve, reject) => fs.access({
      path: destPath,
      success: () => resolve(destPath),
      fail: () => fs.copyFile({
        srcPath: source.slice(1),
        destPath,
        success: () => resolve(destPath),
        fail: reject,
      }),
    }));
  }));
}
