import { NgModule } from '@angular/core';
import { RouterModule, Routes } from '@angular/router';
import { LocationDisclosurePage } from './location-disclosure.page';

const routes: Routes = [
  {
    path: '',
    component: LocationDisclosurePage,
  },
];

@NgModule({
  imports: [RouterModule.forChild(routes)],
  exports: [RouterModule],
})
export class LocationDisclosureRoutingModule {}
