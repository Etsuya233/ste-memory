<PageSection
  title="模型"
  meta={
    testResult && !testResult.error ? (
      <span role="status" className="ste:text-xs ste:text-muted-foreground">
        {testResult.text}
      </span>
    ) : null
  }
  action={
    <Button
      type="button"
      size="sm"
      variant="outline"
      disabled={testing || !draft.baseUrl.trim()}
      onClick={() => void runTest()}
      data-action="test-connection"
    >
      {testing ? "正在测试…" : "测试连接"}
    </Button>
  }
>
  <FieldGroup className="ste:gap-3">
    <Field orientation="horizontal" className="ste:grid ste:grid-cols-[auto_minmax(0,1fr)]">
      <FieldLabel htmlFor="agent-connection-model-list" className="ste:shrink-0">
        可用模型
      </FieldLabel>
      <NativeSelect
        id="agent-connection-model-list"
        className="ste:min-w-0 ste:w-full"
        disabled={testing || !models.length}
        value={models.includes(draft.model) ? draft.model : ""}
        onChange={(event) => change({ ...draft, model: event.target.value })}
      >
        <NativeSelectOption value="" disabled>
          {testing
            ? "获取中…"
            : models.length
              ? "选择模型"
              : testResult && !testResult.error
                ? "暂无可用模型"
                : "测试连接后可选"}
        </NativeSelectOption>
        {models.map((model) => (
          <NativeSelectOption key={model} value={model}>
            {model}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </Field>
    <Field orientation="horizontal" className="ste:grid ste:grid-cols-[auto_minmax(0,1fr)]">
      <FieldLabel htmlFor="agent-connection-model" className="ste:shrink-0">
        模型名称
      </FieldLabel>
      <Input
        id="agent-connection-model"
        className="ste:min-w-0 ste:w-full"
        placeholder="可直接输入"
        value={draft.model}
        required
        onChange={(event) => change({ ...draft, model: event.target.value })}
      />
    </Field>
    {testResult?.error && <StatusNotice variant="destructive">{testResult.text}</StatusNotice>}
  </FieldGroup>
</PageSection>;
