import * as React from "react";
import { createRoot } from "react-dom/client";
import { Button } from "../../packages/ui/upstream/base-luma/button";
import { Input } from "../../packages/ui/upstream/base-luma/input";
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogClose,
} from "../../packages/ui/upstream/base-luma/dialog";
import { UIRoot, type Tone, type ThemeOverrides } from "../../packages/ui/src/root/ui-root";

export function mount(container: HTMLElement, id: string, portalContainer?: HTMLElement) {
  const root = createRoot(container);
  let changeTone: (tone: Tone) => void;
  let changeOpen: (open: boolean) => void;
  let changeOverrides: (overrides: Partial<Record<Tone, ThemeOverrides>>) => void;
  function Consumer() {
    const [tone, setTone] = React.useState<Tone>("light");
    const [open, setOpen] = React.useState(false);
    const [name, setName] = React.useState("");
    const [overrides, setOverrides] = React.useState<Partial<Record<Tone, ThemeOverrides>>>({});
    changeTone = setTone;
    changeOpen = setOpen;
    changeOverrides = setOverrides;
    return (
      <UIRoot
        tone={tone}
        themeOverrides={overrides}
        portalContainer={portalContainer}
        data-testid={`${id}-root`}
      >
        <section className="grid gap-4 p-6" style={{ width: 480 }}>
          <header>
            <h2 className="text-lg font-medium">Luma 原始组件 · {id.toUpperCase()}</h2>
            <p className="text-muted-foreground">源码保留，统一映射和隔离</p>
          </header>
          <label htmlFor={`${id}-name`}>连接名称</label>
          <Input
            id={`${id}-name`}
            data-testid={`${id}-input`}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="输入内容后切换深浅色"
          />
          <div className="flex flex-wrap gap-2">
            <Button data-testid={`${id}-primary`} className="border-b-[length:var(--proof-border)]">
              主要操作
            </Button>
            <Button variant="secondary" data-testid={`${id}-secondary`}>
              次要操作
            </Button>
            <Button variant="outline" data-testid={`${id}-outline`}>
              边框操作
            </Button>
            <Button variant="destructive" data-testid={`${id}-danger`}>
              危险操作
            </Button>
            <Button disabled data-testid={`${id}-disabled`}>
              禁用操作
            </Button>
            <Button size="sm" data-testid={`${id}-small`}>
              小尺寸
            </Button>
          </div>
          <Button className="h-[53px] rounded-[13px]" data-testid={`${id}-arbitrary`}>
            自动扫描任意值工具类
          </Button>
          <Button variant="outline" onClick={() => setTone(tone === "light" ? "dark" : "light")}>
            切换深浅色
          </Button>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger render={<Button data-testid={`${id}-trigger`} />}>
              打开原始 Dialog
            </DialogTrigger>
            <DialogContent data-testid={`${id}-dialog`}>
              <DialogHeader>
                <DialogTitle>连接设置</DialogTitle>
                <DialogDescription>保留原始 Luma 布局与状态，只统一接入 Portal。</DialogDescription>
              </DialogHeader>
              <Input
                data-testid={`${id}-dialog-input`}
                aria-label="弹窗连接名称"
                defaultValue="未保存草稿"
              />
              <DialogFooter>
                <DialogClose render={<Button data-testid={`${id}-close`} />}>完成</DialogClose>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </section>
      </UIRoot>
    );
  }
  root.render(<Consumer />);
  return {
    tone(value: Tone) {
      changeTone(value);
    },
    dialog(value: boolean) {
      changeOpen(value);
    },
    overrides(value: Partial<Record<Tone, ThemeOverrides>>) {
      changeOverrides(value);
    },
    unmount() {
      root.unmount();
    },
  };
}
