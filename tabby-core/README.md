# Tabby Core Plugin

See also:

* [Settings plugin API](../tabby-settings/)
* [Terminal plugin API](../tabby-terminal/)
* [Local terminal API](../tabby-local/)
* [Linkifier plugin API](../tabby-linkifier/)

This module provides:

* tabbed interface services
* toolbar UI
* config file management
* hotkeys
* tab recovery
* logging
* theming

Using the API:

```ts
import { AppService, TabContextMenuItemProvider } from 'tabby-core'
```

Exporting your subclasses:

```ts
@NgModule({
  ...
  providers: [
    ...
    { provide: TabContextMenuItemProvider, useClass: MyContextMenu, multi: true },
    ...
  ]
})
```
