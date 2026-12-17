/**
 * 应用入口：初始化 Vue 3 实例，按需注册所用 Ant Design Vue 组件并加载全局暗黑鎏金样式。
 */
import { createApp } from 'vue';
import {
  AutoComplete,
  Button,
  Checkbox,
  ConfigProvider,
  Divider,
  Dropdown,
  Form,
  Input,
  InputNumber,
  Menu,
  Modal,
  Popconfirm,
  Radio,
  Segmented,
  Select,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
} from 'ant-design-vue';
import 'ant-design-vue/dist/reset.css';
import './styles/theme.css';
import App from './App.vue';

const app = createApp(App);

for (const plugin of [
  ConfigProvider,
  Button,
  Tooltip,
  Input,
  InputNumber,
  Segmented,
  Popconfirm,
  Checkbox,
  Modal,
  Form,
  Radio,
  AutoComplete,
  Switch,
  Divider,
  Select,
  Dropdown,
  Menu,
  Tag,
  Tabs,
  Table,
]) {
  app.use(plugin);
}

app.mount('#app');
