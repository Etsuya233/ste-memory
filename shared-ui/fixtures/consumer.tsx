import * as React from "react";
import { createRoot } from "react-dom/client";
import {
  UIRoot,
  Button,
  Input,
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogClose,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectGroup,
  SelectItem,
} from "@ste/ui";
import type { Appearance, ThemeOverrides, Tone } from "@ste/ui";

export function mount(container: HTMLElement, id: string, portalContainer?: HTMLElement) {
  const root = createRoot(container);
  let changeTheme: (appearance: Appearance, tone: Tone) => void;
  let changeOpen: (open: boolean) => void;
  let changeOverrides: (overrides: Partial<Record<Tone, ThemeOverrides>>) => void;
  function Consumer() {
    const [appearance, setAppearance] = React.useState<Appearance | undefined>(
      id === "a" ? undefined : "nova",
    );
    const currentAppearance = appearance ?? "luma";
    const appearanceNames = { luma: "Luma", nova: "Nova", ios26: "iOS 26" };
    const appearances: Appearance[] = ["luma", "nova", "ios26"];
    const [tone, setTone] = React.useState<"light" | "dark">(id === "a" ? "light" : "dark");
    const [value, setValue] = React.useState("");
    const [selection, setSelection] = React.useState<string | null>("alpha");
    const [open, setOpen] = React.useState(false);
    const [overrides, setOverrides] = React.useState<Partial<Record<Tone, ThemeOverrides>>>({});
    changeOpen = setOpen;
    changeOverrides = setOverrides;
    changeTheme = (nextAppearance, nextTone) => {
      setAppearance(nextAppearance);
      setTone(nextTone);
    };
    const choices = (
      <Select
        value={selection}
        onValueChange={setSelection}
        items={[
          { value: "alpha", label: "第一项 Alpha" },
          { value: "beta", label: "第二项 Beta" },
          { value: "disabled", label: "禁用项" },
        ]}
      >
        <SelectTrigger aria-label={`${id} choice`} data-testid={`${id}-select`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent data-testid={`${id}-options`}>
          <SelectGroup>
            <SelectItem value="alpha">第一项 Alpha</SelectItem>
            <SelectItem value="beta">第二项 Beta</SelectItem>
            <SelectItem value="disabled" disabled>
              禁用项
            </SelectItem>
          </SelectGroup>
        </SelectContent>
      </Select>
    );
    return (
      <UIRoot
        appearance={appearance}
        tone={tone}
        themeOverrides={overrides}
        portalContainer={portalContainer}
        data-testid={`${id}-root`}
      >
        <section style={{ padding: 24, display: "grid", gap: 16 }}>
          <header>
            <h2 style={{ margin: 0 }}>
              {appearanceNames[currentAppearance]} · 独立消费者 {id.toUpperCase()}
            </h2>
            <p className="sui:text-muted-foreground" data-testid={`${id}-utility`}>
              同一文档内的主题、表单与嵌套浮层
            </p>
          </header>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <Button
              variant="outline"
              onClick={() =>
                setAppearance(
                  appearances[(appearances.indexOf(currentAppearance) + 1) % appearances.length],
                )
              }
            >
              切换风格
            </Button>
            <Button variant="outline" onClick={() => setTone(tone === "light" ? "dark" : "light")}>
              切换明暗
            </Button>
          </div>
          <label htmlFor={`${id}-input`}>连接名称</label>
          <Input
            id={`${id}-input`}
            data-testid={`${id}-input`}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder="输入后切换主题，内容和焦点保留"
          />
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <Button data-testid={`${id}-primary`}>主要操作</Button>
            <Button variant="secondary">次要操作</Button>
            <Button variant="destructive">危险操作</Button>
            <Button data-testid={`${id}-disabled`} disabled>
              禁用操作
            </Button>
            <Button data-testid={`${id}-small`} size="sm">
              小尺寸
            </Button>
          </div>
          <Input
            aria-label="错误状态"
            aria-invalid="true"
            defaultValue="示例错误：请填写有效名称"
          />
          <Input aria-label="禁用输入" disabled defaultValue="只读展示" />
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger render={<Button data-testid={`${id}-dialog-trigger`} />}>
              打开设置弹窗
            </DialogTrigger>
            <DialogContent data-testid={`${id}-dialog`}>
              <DialogTitle>消费者 {id.toUpperCase()} 设置</DialogTitle>
              <DialogDescription>验证 Dialog → Select 的键盘、主题与焦点恢复。</DialogDescription>
              <Input
                aria-label={`${id} dialog input`}
                data-testid={`${id}-dialog-input`}
                placeholder="弹窗内输入"
              />
              {choices}
              <DialogClose render={<Button data-testid={`${id}-dialog-close`} />}>完成</DialogClose>
            </DialogContent>
          </Dialog>
          <p style={{ margin: 0 }}>
            当前：{currentAppearance} / {tone} · 选择：{selection}
          </p>
        </section>
      </UIRoot>
    );
  }
  root.render(<Consumer />);
  return {
    theme(appearance: Appearance, tone: Tone) {
      changeTheme(appearance, tone);
    },
    dialog(open: boolean) {
      changeOpen(open);
    },
    overrides(value: Partial<Record<Tone, ThemeOverrides>>) {
      changeOverrides(value);
    },
    unmount() {
      root.unmount();
    },
  };
}
