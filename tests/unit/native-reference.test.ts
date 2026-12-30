import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

type Board = { id:number; route:string; states:Record<string,string>; variants:Record<string,unknown> };
type Renderer = {
  loadBoards(): Board[];
  drawBoard(view:unknown, width?:number, height?:number, bottom?:boolean, transitionMs?:number): {
    svg:string; abbreviated:string[]; overflow:number; designContentSha256:string
  };
  exportBoards(dst:string, width?:number):Promise<unknown>
};
const renderer = "../../scripts/native-reference.mjs";
const { loadBoards, drawBoard, exportBoards }: Renderer = await import(renderer);
const pages = loadBoards();

it("keeps the short retired-link recovery distinct from the story recovery", () => {
  for (const id of [8,9,10]) {
    const { variants }=pages[id]!;
    const failure=drawBoard(variants.error);
    expect(failure.svg).toContain("跳转中断");
    expect(failure.svg).toContain("返回社区");
    expect(failure.svg).not.toContain("重新打开");
    const start=drawBoard(variants.loading);
    const during=drawBoard(variants.loading,393,852,false,200);
    expect(during.designContentSha256).toBe(start.designContentSha256);
    expect(during.svg).toContain('fill="url(#readLight)"');
    expect(during.svg).not.toContain("rotate(");
    expect(during.svg).not.toEqual(start.svg);
    expect(drawBoard(variants.loading,393,852,false,1700).svg).toEqual(during.svg);
    expect(during.svg.match(/fill="#eee7f2"/g)).toHaveLength(8);
    expect(during.svg.match(/width="178.5"[^>]*rx="8" fill="#eee7f2"/g)).toHaveLength(4);
    expect(()=>drawBoard(variants.loading,393,852,false,-1)).toThrow("Invalid transition time");
  }
  expect(drawBoard(pages[35]!.variants.error).svg).toContain("重新打开");
  expect(drawBoard(pages[35]!.variants.empty).svg).toContain("帖子链接无效。");
  expect(drawBoard(pages[35]!.variants.loading).svg).toContain('rx="19" fill="#eee7f2"');
});

it("maps every applicable state to an independent design without accepting a test or filling excluded cases", () => {
  const manifest = JSON.parse(readFileSync("docs/evidence/visual/current-source-acceptance.json", "utf8"));
  expect(pages).toHaveLength(48);
  let applicable = 0;
  for (const page of pages) {
    const row = manifest.routeCoverage[page.id];
    expect(page.route).toBe(row.route);
    expect(Object.keys(page.states)).toHaveLength(9);
    const expected = row.states.filter((s:{applicability:string}) => s.applicability==="applicable")
      .map((s:{state:string}) => s.state);
    expect(Object.keys(page.variants).sort(), page.route).toEqual(expected.sort());
    applicable += expected.length;
  }
  expect(applicable).toBe(444);
});

it("keeps identifiers, headings and amounts intact at narrow and wide reference sizes", () => {
  for (const [width,height] of [[375,812],[393,852],[412,923],[427,952],[440,956]] as const) {
    for (const page of pages) for (const [key,view] of Object.entries(page.variants)) {
      const board = drawBoard(view, width, height);
      if (board.abbreviated.length) {
        expect(key).toBe("long-copy");
        expect([29,30,31,32]).toContain(page.id);
        for (const label of board.abbreviated) expect(label).toMatch(/^(小满在海边记录日常护理和生活|初夏在湖畔的每一天与季节更替)$/);
      }
      if (!board.svg.startsWith("<svg ") || /NaN|Infinity|undefined/.test(board.svg.replace(/xlink:href="[^"]+"/g,""))
        || !Number.isInteger(board.overflow) || board.overflow<0)
        throw new Error(page.route+" "+key);
    }
  }
});

it("rejects writes to evidence, existing or aliased folders and invalid dimensions", async () => {
  const root=mkdtempSync(join(realpathSync(tmpdir()),"cisme-board-test-"));
  try {
    symlinkSync(process.cwd(),join(root,"alias"),"dir");
    await expect(exportBoards(join(root,"alias","side-effect"))).rejects.toThrow(/physical/);
    await expect(exportBoards(root)).rejects.toThrow(/new output/);
    await expect(exportBoards("docs/evidence/unused")).rejects.toThrow(/new output/);
    await expect(exportBoards(join(root,"invalid"),-1)).rejects.toThrow(/viewport/);
  } finally {
    rmSync(root,{recursive:true});
  }
});
